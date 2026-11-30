"""Pure-stdlib Google Drive v3 sync helper executed inside an isolated Colab namespace."""

import base64, concurrent.futures, http.client, json, mimetypes, os, re, threading, time, urllib.error, urllib.parse, urllib.request, uuid

DEFAULT_API_BASE = "https://www.googleapis.com/drive/v3"
DEFAULT_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3"
FOLDER_MIME = "application/vnd.google-apps.folder"
WORKSPACE_PREFIX = "application/vnd.google-apps."
CHUNK_SIZE = 8 * 1024 * 1024  # 8 MiB (multiple of 256 KiB)
RETRY_CODES = {429, 500, 502, 503, 504}
_UNSET = object()


class DriveHttpError(RuntimeError):
    """HTTP error raised by Google Drive REST calls, retaining HTTP status."""

    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def _scrub(text, token):
    s = str(text or "")
    return s.replace(token, "[REDACTED]") if token else s


def _escape_q(val):
    return str(val).replace("\\", "\\\\").replace("'", "\\'")


def normalize_drive_path(drive_path):
    s = str(drive_path or "").strip().strip("/")
    low = s.lower()
    if low in ("my drive", "mydrive"):
        s = ""
    elif low.startswith("my drive/"):
        s = s[9:].lstrip("/")
    elif low.startswith("mydrive/"):
        s = s[8:].lstrip("/")
    segs = s.split("/") if s else []
    if not segs or any(p in ("", ".", "..") for p in segs):
        raise ValueError(f"invalid drivePath: {drive_path}")
    return segs, "/".join(segs)


def resolve_remote_path(remote_path, content_root="/content"):
    raw = str(remote_path or "").strip().replace("\\", "/")
    segs = [p for p in raw.split("/") if p] if raw else []
    if not segs or any(p in (".", "..") for p in segs):
        raise ValueError(f"invalid remotePath: {remote_path}")
    root = content_root or "/content"
    if raw.startswith("/") and os.path.normpath(root) == os.path.normpath("/content"):
        return "/" + "/".join(segs)
    rel_segs = segs[1:] if segs[0] == "content" else segs
    return os.path.join(root, *rel_segs) if rel_segs else root


def _rm_quiet(path):
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def _request(cfg, method, url, headers=None, data=None, allow_308=False, stream_to=None, max_attempts=3):
    token = cfg["token"]
    hdrs = {"Authorization": f"Bearer {token}", **(headers or {})}
    if cfg.get("quota_project"):
        hdrs["X-Goog-User-Project"] = cfg["quota_project"]
    safe_url = url.split("?")[0]
    attempts = max(1, int(max_attempts))

    for attempt in range(attempts):
        if attempt > 0:
            time.sleep(0.25 * (2 ** (attempt - 1)))
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        part = None
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                resp_hdrs = {k.lower(): v for k, v in resp.headers.items()} if resp.headers else {}
                if stream_to:
                    os.makedirs(os.path.dirname(stream_to) or ".", exist_ok=True)
                    part = f"{stream_to}.part-{uuid.uuid4().hex[:8]}"
                    total = 0
                    with open(part, "wb") as fh:
                        while chunk := resp.read(CHUNK_SIZE):
                            fh.write(chunk)
                            total += len(chunk)
                    content_encoding = (resp_hdrs.get("content-encoding") or "").strip()
                    content_length = (resp_hdrs.get("content-length") or "").strip()
                    if not content_encoding and content_length.isdigit() and total != int(content_length):
                        raise http.client.IncompleteRead(b"", expected=int(content_length) - total)
                    os.replace(part, stream_to)
                    part = None
                    return resp.status, resp_hdrs, total
                return resp.status, resp_hdrs, resp.read()
        except urllib.error.HTTPError as e:
            if allow_308 and e.code == 308:
                resp_hdrs = {k.lower(): v for k, v in e.headers.items()} if e.headers else {}
                e.close()
                return 308, resp_hdrs, b""
            code = e.code
            body = e.read(512).decode("utf-8", "replace") if e.fp else ""
            e.close()
            _rm_quiet(part)
            if code in RETRY_CODES and attempt < attempts - 1:
                continue
            raise DriveHttpError(_scrub(f"Drive HTTP {code} {method} {safe_url}: {body}", token), status=code) from None
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as e:
            _rm_quiet(part)
            if attempt < attempts - 1:
                continue
            raise RuntimeError(_scrub(f"Drive network error {method} {safe_url}: {e}", token)) from None


def _json_request(cfg, method, url, body=None, headers=None):
    hdrs = dict(headers or {})
    data = json.dumps(body).encode("utf-8") if body is not None else None
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json; charset=UTF-8")
    _, resp_hdrs, raw = _request(cfg, method, url, headers=hdrs, data=data)
    return (json.loads(raw.decode("utf-8")) if raw else {}), resp_hdrs


def _list_files(cfg, q):
    items, page_token = [], None
    while True:
        params = {
            "q": q, "spaces": "drive", "pageSize": 1000, "orderBy": "modifiedTime desc",
            "fields": "nextPageToken,files(id,name,mimeType,size,modifiedTime)",
            "supportsAllDrives": "true", "includeItemsFromAllDrives": "true",
        }
        if page_token:
            params["pageToken"] = page_token
        data, _ = _json_request(cfg, "GET", f"{cfg['api_base']}/files?{urllib.parse.urlencode(params)}")
        items.extend(data.get("files") or [])
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return items


def _find_child(cfg, parent_id, name, mime_type=None):
    q = f"'{_escape_q(parent_id)}' in parents and name = '{_escape_q(name)}' and trashed = false"
    if mime_type:
        q += f" and mimeType = '{_escape_q(mime_type)}'"
    files = _list_files(cfg, q)
    return files[0] if files else None


def _create_folder(cfg, parent_id, name):
    url = f"{cfg['api_base']}/files?supportsAllDrives=true&fields=id,name,mimeType"
    created, _ = _json_request(cfg, "POST", url, body={"name": name, "mimeType": FOLDER_MIME, "parents": [parent_id]})
    return created["id"]


def _ensure_one_folder(cfg, parent_id, name):
    existing = _find_child(cfg, parent_id, name, mime_type=FOLDER_MIME)
    return existing["id"] if existing else _create_folder(cfg, parent_id, name)


def _ensure_folder_path(cfg, segs):
    cur = "root"
    for seg in segs:
        cur = _ensure_one_folder(cfg, cur, seg)
    return cur


def _map_files(fn, tasks):
    """Run file transfer tasks with bounded 4-thread concurrency in deterministic order."""
    task_list = list(tasks)
    if not task_list:
        return []
    if len(task_list) == 1:
        return [fn(task_list[0])]

    stop = threading.Event()
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=4)
    results = {}
    completed_cleanly = False

    def _run(task):
        if stop.is_set():
            return None
        return fn(task)

    try:
        fut_to_idx = {pool.submit(_run, task): idx for idx, task in enumerate(task_list)}
        for fut in concurrent.futures.as_completed(fut_to_idx):
            idx = fut_to_idx[fut]
            try:
                results[idx] = fut.result()
            except BaseException:
                stop.set()
                for pending in fut_to_idx:
                    pending.cancel()
                raise
        completed_cleanly = True
    finally:
        pool.shutdown(wait=completed_cleanly, cancel_futures=not completed_cleanly)

    return [results[i] for i in range(len(task_list))]


def _parse_range_next_offset(hdrs):
    m = re.search(r"bytes=0-(\d+)", (hdrs or {}).get("range", ""), re.IGNORECASE)
    return int(m.group(1)) + 1 if m else None


def _query_resumable_offset(cfg, session_uri, total_size, name, offset, err_count, session_try, last_err=None):
    """Query Drive upload session offset via Content-Range: bytes */<total> after unconfirmed or failed chunk PUT."""
    while True:
        err_count += 1
        if err_count > 5:
            raise RuntimeError(f"Drive resumable upload stalled for {name} at offset {offset}") from last_err
        time.sleep(0.5 * err_count)
        try:
            q_status, q_hdrs, q_raw = _request(
                cfg,
                "PUT",
                session_uri,
                headers={"Content-Length": "0", "Content-Range": f"bytes */{total_size}"},
                data=b"",
                allow_308=True,
                max_attempts=1,
            )
        except RuntimeError as q_err:
            q_err_status = getattr(q_err, "status", None)
            if q_err_status == 410:
                if session_try == 0:
                    return "restart", session_uri, offset, err_count, None
                raise
            if q_err_status in RETRY_CODES or q_err_status is None:
                last_err = q_err
                continue
            raise
        if q_status in (200, 201):
            return "done", session_uri, offset, err_count, (json.loads(q_raw.decode("utf-8")) if q_raw else {})
        if q_status == 410:
            if session_try == 0:
                return "restart", session_uri, offset, err_count, None
            raise DriveHttpError(_scrub(f"Drive HTTP 410 PUT {session_uri.split('?')[0]}", cfg["token"]), status=410)
        if q_status == 308:
            if q_hdrs.get("location"):
                session_uri = urllib.parse.urljoin(session_uri, q_hdrs["location"])
            q_next = _parse_range_next_offset(q_hdrs)
            if q_next is not None and q_next > offset:
                return "retry", session_uri, q_next, 0, None
            return "retry", session_uri, (q_next if q_next is not None else 0), err_count, None
        return "done", session_uri, offset, err_count, (json.loads(q_raw.decode("utf-8")) if q_raw else {})


def _resumable_upload(cfg, parent_id, name, total_size, read_slice, mime_type=None, existing_item=_UNSET):
    existing = _find_child(cfg, parent_id, name) if existing_item is _UNSET else existing_item
    if existing and existing.get("mimeType") == FOLDER_MIME:
        raise ValueError(f"Drive target is a folder, expected file: {name}")
    mime = mime_type or mimetypes.guess_type(name)[0] or "application/octet-stream"
    if existing:
        method = "PATCH"
        init_url = f"{cfg['upload_base']}/files/{urllib.parse.quote(existing['id'], safe='')}?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,mimeType"
        meta = {"name": name, "mimeType": mime}
    else:
        method = "POST"
        init_url = f"{cfg['upload_base']}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,mimeType"
        meta = {"name": name, "mimeType": mime, "parents": [parent_id]}

    for session_try in range(2):
        _, resp_hdrs = _json_request(
            cfg,
            method,
            init_url,
            body=meta,
            headers={"X-Upload-Content-Type": mime, "X-Upload-Content-Length": str(total_size)},
        )
        session_uri = resp_hdrs.get("location")
        if not session_uri:
            raise RuntimeError(f"Drive resumable init missing Location for {name}")
        session_uri = urllib.parse.urljoin(init_url, session_uri)

        if total_size == 0:
            try:
                _, _, raw = _request(cfg, "PUT", session_uri, headers={"Content-Length": "0"}, data=b"")
                return json.loads(raw.decode("utf-8")) if raw else {}
            except DriveHttpError as err:
                if err.status == 410 and session_try == 0:
                    continue
                raise

        offset, err_count, restart_session = 0, 0, False
        while offset < total_size:
            to_read = min(CHUNK_SIZE, total_size - offset)
            chunk = read_slice(offset, to_read)
            if not chunk:
                raise RuntimeError(f"Drive resumable upload unexpected EOF for {name} at {offset}/{total_size}")
            end = offset + len(chunk) - 1
            put_hdrs = {
                "Content-Type": mime,
                "Content-Length": str(len(chunk)),
                "Content-Range": f"bytes {offset}-{end}/{total_size}",
            }
            last_err = None
            try:
                status, resp_put_hdrs, raw = _request(
                    cfg, "PUT", session_uri, headers=put_hdrs, data=chunk, allow_308=True, max_attempts=1
                )
            except RuntimeError as err:
                err_status = getattr(err, "status", None)
                if err_status == 410:
                    if session_try == 0:
                        restart_session = True
                        break
                    raise
                if err_status not in RETRY_CODES and err_status is not None:
                    raise
                last_err = err
            else:
                if status == 308:
                    if resp_put_hdrs.get("location"):
                        session_uri = urllib.parse.urljoin(session_uri, resp_put_hdrs["location"])
                    next_offset = _parse_range_next_offset(resp_put_hdrs)
                    if next_offset is not None and next_offset > offset:
                        err_count = 0
                        offset = next_offset
                        continue
                elif status == 410:
                    if session_try == 0:
                        restart_session = True
                        break
                    raise DriveHttpError(_scrub(f"Drive HTTP 410 PUT {session_uri.split('?')[0]}", cfg["token"]), status=410)
                else:
                    return json.loads(raw.decode("utf-8")) if raw else {}

            action, session_uri, offset, err_count, done_meta = _query_resumable_offset(
                cfg, session_uri, total_size, name, offset, err_count, session_try, last_err=last_err
            )
            if action == "done":
                return done_meta
            if action == "restart":
                restart_session = True
                break

        if restart_session:
            continue
        raise RuntimeError(f"Drive resumable upload incomplete for {name}")

    raise RuntimeError(f"Drive resumable upload failed after session restart for {name}")


def _download_media(cfg, file_id, drive_path, dest, files_out=None):
    url = f"{cfg['api_base']}/files/{urllib.parse.quote(file_id, safe='')}?alt=media&supportsAllDrives=true"
    _, _, nbytes = _request(cfg, "GET", url, stream_to=dest)
    entry = {"drivePath": drive_path, "remotePath": dest, "bytes": nbytes}
    if files_out is not None:
        files_out.append(entry)
    return entry


def _collect_pull_tasks(cfg, folder_id, drive_prefix, dest_dir, tasks_out, skipped_out):
    os.makedirs(dest_dir, exist_ok=True)
    seen = set()
    for child in _list_files(cfg, f"'{_escape_q(folder_id)}' in parents and trashed = false"):
        cname = child.get("name", "")
        if cname in ("", ".", "..") or "/" in cname or "\\" in cname or cname in seen:
            continue
        seen.add(cname)
        cdrive, cmime = f"{drive_prefix}/{cname}", child.get("mimeType", "")
        if cmime == FOLDER_MIME:
            _collect_pull_tasks(cfg, child["id"], cdrive, os.path.join(dest_dir, cname), tasks_out, skipped_out)
        elif cmime.startswith(WORKSPACE_PREFIX):
            skipped_out.append({"drivePath": cdrive, "mimeType": cmime, "reason": "workspace_doc"})
        else:
            tasks_out.append((child["id"], cdrive, os.path.join(dest_dir, cname)))


def _pull_folder(cfg, folder_id, drive_prefix, dest_dir, files_out, skipped_out):
    tasks = []
    _collect_pull_tasks(cfg, folder_id, drive_prefix, dest_dir, tasks, skipped_out)
    files_out.extend(_map_files(lambda t: _download_media(cfg, *t), tasks))
    files_out.sort(key=lambda x: x["drivePath"])
    skipped_out.sort(key=lambda x: x["drivePath"])


def pull_entry(cfg, drive_path, remote_path):
    segs, norm_drive = normalize_drive_path(drive_path)
    cur_id, item = "root", None
    for seg in segs:
        item = _find_child(cfg, cur_id, seg)
        if not item:
            raise FileNotFoundError(f"Drive path not found: {norm_drive}")
        cur_id = item["id"]
    dest = resolve_remote_path(remote_path, cfg["content_root"])
    mime, files_out, skipped_out = item.get("mimeType", ""), [], []
    if mime == FOLDER_MIME:
        _pull_folder(cfg, item["id"], norm_drive, dest, files_out, skipped_out)
    elif mime.startswith(WORKSPACE_PREFIX):
        raise ValueError(f"cannot pull Google Workspace native doc ({mime}): {norm_drive}")
    else:
        _download_media(cfg, item["id"], norm_drive, dest, files_out)
    return {"drivePath": norm_drive, "remotePath": dest, "files": files_out, "skipped": skipped_out}


def _upload_local_file(cfg, local_path, parent_id, name, drive_path, existing_item=_UNSET, files_out=None):
    size = os.path.getsize(local_path)

    def read_slice(offset, length):
        with open(local_path, "rb") as fh:
            fh.seek(offset)
            return fh.read(length)

    meta = _resumable_upload(cfg, parent_id, name, size, read_slice, existing_item=existing_item)
    entry = {"remotePath": local_path, "drivePath": drive_path, "id": meta.get("id"), "bytes": size}
    if files_out is not None:
        files_out.append(entry)
    return entry


def _collect_push_tasks(cfg, local_dir, folder_id, drive_prefix, tasks_out, is_new_folder=False, visited_dirs=None):
    if visited_dirs is None:
        visited_dirs = {os.path.realpath(local_dir)}
    folder_map, file_map = {}, {}
    if not is_new_folder:
        for child in _list_files(cfg, f"'{_escape_q(folder_id)}' in parents and trashed = false"):
            cname = child.get("name", "")
            if not cname:
                continue
            if child.get("mimeType") == FOLDER_MIME:
                folder_map.setdefault(cname, child["id"])
            else:
                file_map.setdefault(cname, child)

    entries = sorted(os.listdir(local_dir), key=lambda n: (os.path.islink(os.path.join(local_dir, n)), n))
    for name in entries:
        full, cdrive = os.path.join(local_dir, name), f"{drive_prefix}/{name}"
        if os.path.isdir(full):
            real_sub = os.path.realpath(full)
            if real_sub in visited_dirs:
                continue
            visited_dirs.add(real_sub)
            sub_id = folder_map.get(name)
            created_here = False
            if not sub_id:
                sub_id = _create_folder(cfg, folder_id, name)
                folder_map[name] = sub_id
                created_here = True
            _collect_push_tasks(
                cfg,
                full,
                sub_id,
                cdrive,
                tasks_out,
                is_new_folder=created_here,
                visited_dirs=visited_dirs,
            )
        elif os.path.isfile(full):
            existing = file_map.get(name)
            if existing is None and name in folder_map:
                existing = {"id": folder_map[name], "name": name, "mimeType": FOLDER_MIME}
            tasks_out.append((full, folder_id, name, cdrive, existing))


def _push_dir(cfg, local_dir, folder_id, drive_prefix, files_out):
    if not mimetypes.inited:
        mimetypes.init()
    tasks = []
    visited_dirs = {os.path.realpath(local_dir)}
    _collect_push_tasks(cfg, local_dir, folder_id, drive_prefix, tasks, visited_dirs=visited_dirs)
    files_out.extend(_map_files(lambda t: _upload_local_file(cfg, t[0], t[1], t[2], t[3], existing_item=t[4]), tasks))
    files_out.sort(key=lambda x: x["drivePath"])


def push_entry(cfg, remote_path, drive_path, allow_missing=False):
    src = resolve_remote_path(remote_path, cfg["content_root"])
    segs, norm_drive = normalize_drive_path(drive_path)
    if not os.path.exists(src):
        if allow_missing:
            return {"remotePath": src, "drivePath": norm_drive, "files": [], "missing": True}
        raise FileNotFoundError(f"local runtime path not found: {src}")
    files_out = []
    if os.path.isdir(src):
        _push_dir(cfg, src, _ensure_folder_path(cfg, segs), norm_drive, files_out)
    else:
        _upload_local_file(cfg, src, _ensure_folder_path(cfg, segs[:-1]), segs[-1], norm_drive, files_out=files_out)
    return {"remotePath": src, "drivePath": norm_drive, "files": files_out, "missing": False}


def run_drive_ops(payload, content_root=None):
    cfg = {
        "token": payload["token"],
        "quota_project": payload.get("quota_project") or "",
        "api_base": (payload.get("api_base") or DEFAULT_API_BASE).rstrip("/"),
        "upload_base": (payload.get("upload_base") or DEFAULT_UPLOAD_BASE).rstrip("/"),
        "content_root": payload.get("content_root") or content_root or os.environ.get("COLAB_DRIVE_CONTENT_ROOT") or "/content",
    }
    res = {"ok": True}
    if payload.get("save_script"):
        s = payload["save_script"]
        segs, norm_drive = normalize_drive_path(s["drivePath"])
        raw = base64.b64decode(s["content_b64"])
        meta = _resumable_upload(
            cfg,
            _ensure_folder_path(cfg, segs[:-1]),
            segs[-1],
            len(raw),
            lambda offset, length, data=raw: data[offset : offset + length],
            mime_type="text/x-python",
        )
        res["savedScript"] = {"drivePath": norm_drive, "id": meta.get("id"), "bytes": len(raw)}
    if payload.get("pulls"):
        res["pulled"] = [pull_entry(cfg, p["drivePath"], p["remotePath"]) for p in payload["pulls"]]
    if payload.get("pushes"):
        res["pushed"] = [push_entry(cfg, p["remotePath"], p["drivePath"], bool(p.get("allowMissing", False))) for p in payload["pushes"]]
    return res


def run_and_print(payload):
    print("__COLAB_DRIVE_RESULT__:" + json.dumps(run_drive_ops(payload), ensure_ascii=True))


def run_from_file(payload_path, content_root=None):
    """Read Drive JSON payload from an ephemeral file, zero-wipe and unlink it before any network I/O, then execute."""
    root = content_root or os.environ.get("COLAB_DRIVE_CONTENT_ROOT") or "/content"
    resolved = resolve_remote_path(payload_path, root)
    raw = b""
    try:
        with open(resolved, "rb") as fh:
            raw = fh.read()
    finally:
        if raw:
            try:
                with open(resolved, "r+b") as fh:
                    fh.seek(0)
                    fh.write(b"\x00" * len(raw))
                    fh.flush()
            except OSError:
                pass
        _rm_quiet(resolved)

    payload = json.loads(raw.decode("utf-8"))
    raw = b""
    try:
        res = run_drive_ops(payload, content_root=root)
    finally:
        if isinstance(payload, dict):
            payload.pop("token", None)
    print("__COLAB_DRIVE_RESULT__:" + json.dumps(res, ensure_ascii=True))
