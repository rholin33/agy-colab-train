"""Pure-stdlib Google Drive v3 sync helper executed inside an isolated Colab namespace."""

import base64, json, mimetypes, os, time, urllib.error, urllib.parse, urllib.request, uuid

DEFAULT_API_BASE = "https://www.googleapis.com/drive/v3"
DEFAULT_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3"
FOLDER_MIME = "application/vnd.google-apps.folder"
WORKSPACE_PREFIX = "application/vnd.google-apps."
CHUNK_SIZE = 8 * 1024 * 1024  # 8 MiB (multiple of 256 KiB)
RETRY_CODES = {429, 500, 502, 503, 504}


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


def _request(cfg, method, url, headers=None, data=None, allow_308=False, stream_to=None):
    token = cfg["token"]
    hdrs = {"Authorization": f"Bearer {token}", **(headers or {})}
    if cfg.get("quota_project"):
        hdrs["X-Goog-User-Project"] = cfg["quota_project"]
    safe_url = url.split("?")[0]

    for attempt in range(3):
        if attempt > 0:
            time.sleep(0.25 * (2 ** (attempt - 1)))
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        part = None
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                resp_hdrs = {k.lower(): v for k, v in resp.headers.items()}
                if stream_to:
                    os.makedirs(os.path.dirname(stream_to) or ".", exist_ok=True)
                    part = f"{stream_to}.part-{uuid.uuid4().hex[:8]}"
                    total = 0
                    with open(part, "wb") as fh:
                        while chunk := resp.read(CHUNK_SIZE):
                            fh.write(chunk)
                            total += len(chunk)
                    os.replace(part, stream_to)
                    part = None
                    return resp.status, resp_hdrs, total
                return resp.status, resp_hdrs, resp.read()
        except urllib.error.HTTPError as e:
            if allow_308 and e.code == 308:
                e.close()
                return 308, {}, b""
            code = e.code
            body = e.read(512).decode("utf-8", "replace") if e.fp else ""
            e.close()
            _rm_quiet(part)
            if code in RETRY_CODES and attempt < 2:
                continue
            raise RuntimeError(_scrub(f"Drive HTTP {code} {method} {safe_url}: {body}", token)) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            _rm_quiet(part)
            if attempt < 2:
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


def _ensure_one_folder(cfg, parent_id, name):
    existing = _find_child(cfg, parent_id, name, mime_type=FOLDER_MIME)
    if existing:
        return existing["id"]
    url = f"{cfg['api_base']}/files?supportsAllDrives=true&fields=id,name,mimeType"
    created, _ = _json_request(cfg, "POST", url, body={"name": name, "mimeType": FOLDER_MIME, "parents": [parent_id]})
    return created["id"]


def _ensure_folder_path(cfg, segs):
    cur = "root"
    for seg in segs:
        cur = _ensure_one_folder(cfg, cur, seg)
    return cur


def _resumable_upload(cfg, parent_id, name, total_size, chunk_iter, mime_type=None):
    existing = _find_child(cfg, parent_id, name)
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
    _, resp_hdrs = _json_request(cfg, method, init_url, body=meta, headers={"X-Upload-Content-Type": mime, "X-Upload-Content-Length": str(total_size)})
    session_uri = resp_hdrs.get("location")
    if not session_uri:
        raise RuntimeError(f"Drive resumable init missing Location for {name}")
    if total_size == 0:
        _, _, raw = _request(cfg, "PUT", session_uri, headers={"Content-Length": "0"}, data=b"")
        return json.loads(raw.decode("utf-8")) if raw else {}
    offset, final_meta = 0, None
    for chunk in chunk_iter():
        end = offset + len(chunk) - 1
        put_hdrs = {"Content-Type": mime, "Content-Length": str(len(chunk)), "Content-Range": f"bytes {offset}-{end}/{total_size}"}
        status, _, raw = _request(cfg, "PUT", session_uri, headers=put_hdrs, data=chunk, allow_308=True)
        offset += len(chunk)
        if status != 308:
            final_meta = json.loads(raw.decode("utf-8")) if raw else {}
    if final_meta is None:
        raise RuntimeError(f"Drive resumable upload incomplete for {name}")
    return final_meta


def _download_media(cfg, file_id, drive_path, dest, files_out):
    url = f"{cfg['api_base']}/files/{urllib.parse.quote(file_id, safe='')}?alt=media&supportsAllDrives=true"
    _, _, nbytes = _request(cfg, "GET", url, stream_to=dest)
    files_out.append({"drivePath": drive_path, "remotePath": dest, "bytes": nbytes})


def _pull_folder(cfg, folder_id, drive_prefix, dest_dir, files_out, skipped_out):
    os.makedirs(dest_dir, exist_ok=True)
    seen = set()
    for child in _list_files(cfg, f"'{_escape_q(folder_id)}' in parents and trashed = false"):
        cname = child.get("name", "")
        if cname in ("", ".", "..") or "/" in cname or "\\" in cname or cname in seen:
            continue
        seen.add(cname)
        cdrive, cmime = f"{drive_prefix}/{cname}", child.get("mimeType", "")
        if cmime == FOLDER_MIME:
            _pull_folder(cfg, child["id"], cdrive, os.path.join(dest_dir, cname), files_out, skipped_out)
        elif cmime.startswith(WORKSPACE_PREFIX):
            skipped_out.append({"drivePath": cdrive, "mimeType": cmime, "reason": "workspace_doc"})
        else:
            _download_media(cfg, child["id"], cdrive, os.path.join(dest_dir, cname), files_out)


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


def _upload_local_file(cfg, local_path, parent_id, name, drive_path, files_out):
    size = os.path.getsize(local_path)
    def gen():
        with open(local_path, "rb") as fh:
            while buf := fh.read(CHUNK_SIZE):
                yield buf
    meta = _resumable_upload(cfg, parent_id, name, size, gen)
    files_out.append({"remotePath": local_path, "drivePath": drive_path, "id": meta.get("id"), "bytes": size})


def _push_dir(cfg, local_dir, folder_id, drive_prefix, files_out):
    for name in sorted(os.listdir(local_dir)):
        full, cdrive = os.path.join(local_dir, name), f"{drive_prefix}/{name}"
        if os.path.isdir(full):
            _push_dir(cfg, full, _ensure_one_folder(cfg, folder_id, name), cdrive, files_out)
        elif os.path.isfile(full):
            _upload_local_file(cfg, full, folder_id, name, cdrive, files_out)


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
        _upload_local_file(cfg, src, _ensure_folder_path(cfg, segs[:-1]), segs[-1], norm_drive, files_out)
    return {"remotePath": src, "drivePath": norm_drive, "files": files_out, "missing": False}


def run_drive_ops(payload):
    cfg = {
        "token": payload["token"],
        "quota_project": payload.get("quota_project") or "",
        "api_base": (payload.get("api_base") or DEFAULT_API_BASE).rstrip("/"),
        "upload_base": (payload.get("upload_base") or DEFAULT_UPLOAD_BASE).rstrip("/"),
        "content_root": payload.get("content_root") or os.environ.get("COLAB_DRIVE_CONTENT_ROOT") or "/content",
    }
    res = {"ok": True}
    if payload.get("save_script"):
        s = payload["save_script"]
        segs, norm_drive = normalize_drive_path(s["drivePath"])
        raw = base64.b64decode(s["content_b64"])
        meta = _resumable_upload(cfg, _ensure_folder_path(cfg, segs[:-1]), segs[-1], len(raw), lambda: (raw[i : i + CHUNK_SIZE] for i in range(0, len(raw), CHUNK_SIZE)), mime_type="text/x-python")
        res["savedScript"] = {"drivePath": norm_drive, "id": meta.get("id"), "bytes": len(raw)}
    if payload.get("pulls"):
        res["pulled"] = [pull_entry(cfg, p["drivePath"], p["remotePath"]) for p in payload["pulls"]]
    if payload.get("pushes"):
        res["pushed"] = [push_entry(cfg, p["remotePath"], p["drivePath"], bool(p.get("allowMissing", False))) for p in payload["pushes"]]
    return res


def run_and_print(payload):
    print("__COLAB_DRIVE_RESULT__:" + json.dumps(run_drive_ops(payload), ensure_ascii=True))
