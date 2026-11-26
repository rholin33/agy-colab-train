#!/usr/bin/env bash
# install.sh -- Install agy-colab-train into Antigravity ($HOME/.gemini/config/plugins/colab-train)
set -eu

usage() {
  cat <<'EOF'
install.sh -- Install agy-colab-train into Antigravity ($HOME/.gemini/config/plugins/colab-train)

Usage:
  ./install.sh -p <YOUR_GCP_PROJECT_ID> [--force]
  ./install.sh --project-id <YOUR_GCP_PROJECT_ID> [-f]

Options:
  -p, --project-id <ID>  Google Cloud Project ID for Colab quota & Drive API (required)
  -f, --force            Overwrite existing mcp_config.json
  -h, --help             Show this help message and exit
EOF
}

find_node() {
  if found=$(command -v node 2>/dev/null) && [ -f "$found" ] && [ -x "$found" ]; then
    printf '%s\n' "$found"
    return 0
  fi
  for p in \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"
  do
    if [ -f "$p" ] && [ -x "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

find_gcloud() {
  if found=$(command -v gcloud 2>/dev/null) && [ -f "$found" ] && [ -x "$found" ]; then
    printf '%s\n' "$found"
    return 0
  fi
  if [ -n "${CLOUDSDK_ROOT_DIR:-}" ] && [ -f "$CLOUDSDK_ROOT_DIR/bin/gcloud" ] && [ -x "$CLOUDSDK_ROOT_DIR/bin/gcloud" ]; then
    printf '%s\n' "$CLOUDSDK_ROOT_DIR/bin/gcloud"
    return 0
  fi
  for p in \
    "$HOME/google-cloud-sdk/bin/gcloud" \
    "/opt/homebrew/bin/gcloud" \
    "/opt/homebrew/share/google-cloud-sdk/bin/gcloud" \
    "/usr/local/bin/gcloud" \
    "/usr/local/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin/gcloud" \
    "/usr/lib/google-cloud-sdk/bin/gcloud" \
    "/usr/bin/gcloud" \
    "/snap/bin/gcloud"
  do
    if [ -f "$p" ] && [ -x "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

PROJECT_ID=""
FORCE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    -p|--project-id)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        printf 'Error: %s requires a non-empty project ID.\n' "$1" >&2
        usage >&2
        exit 1
      fi
      PROJECT_ID="$2"
      shift 2
      ;;
    --project-id=*)
      PROJECT_ID="${1#*=}"
      if [ -z "$PROJECT_ID" ]; then
        printf 'Error: --project-id requires a non-empty project ID.\n' >&2
        usage >&2
        exit 1
      fi
      shift
      ;;
    -f|--force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "$PROJECT_ID" ]; then
  printf 'Error: -p / --project-id is required.\n' >&2
  usage >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_DIR="$HOME/.gemini/config/plugins/colab-train"

NODE_BIN=$(find_node || true)
if [ -z "$NODE_BIN" ]; then
  printf 'Error: node not found. Please install Node.js 18+.\n' >&2
  exit 1
fi

NODE_VER=$("$NODE_BIN" -v 2>/dev/null || true)
NODE_MAJOR=$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || true)
case "$NODE_MAJOR" in
  ''|*[!0-9]*)
    printf 'Error: failed to determine Node.js version from %s.\n' "$NODE_BIN" >&2
    exit 1
    ;;
esac
if [ "$NODE_MAJOR" -lt 18 ]; then
  printf 'Error: Node.js 18+ is required (found %s at %s).\n' "${NODE_VER:-unknown}" "$NODE_BIN" >&2
  exit 1
fi

GCLOUD_BIN=$(find_gcloud || true)
if [ -z "$GCLOUD_BIN" ]; then
  printf 'Error: gcloud not found. Please install Google Cloud SDK.\n' >&2
  exit 1
fi

printf '[1/3] Installing plugin files into %s ...\n' "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR/skills/colab-train" "$PLUGIN_DIR/tools"

cp -f "$SCRIPT_DIR/plugin.json" "$PLUGIN_DIR/plugin.json"
cp -f "$SCRIPT_DIR/skills/colab-train/SKILL.md" "$PLUGIN_DIR/skills/colab-train/SKILL.md"
cp -f "$SCRIPT_DIR/tools/colab_client.mjs" "$PLUGIN_DIR/tools/colab_client.mjs"
cp -f "$SCRIPT_DIR/tools/colab_drive_helper.py" "$PLUGIN_DIR/tools/colab_drive_helper.py"
cp -f "$SCRIPT_DIR/tools/colab-mcp-server.mjs" "$PLUGIN_DIR/tools/colab-mcp-server.mjs"
chmod +x "$PLUGIN_DIR/tools/colab-mcp-server.mjs"

MCP_PATH="$PLUGIN_DIR/mcp_config.json"
if [ -f "$MCP_PATH" ] && [ "$FORCE" -eq 0 ]; then
  printf '[2/3] Existing mcp_config.json found; skipping overwrite (pass --force to regenerate).\n'
else
  printf "[2/3] Generating mcp_config.json for project '%s' ...\n" "$PROJECT_ID"
  MCP_NODE="$NODE_BIN" \
  MCP_SERVER_PATH="$PLUGIN_DIR/tools/colab-mcp-server.mjs" \
  MCP_PROJECT_ID="$PROJECT_ID" \
  MCP_GCLOUD_CMD="$GCLOUD_BIN" \
  MCP_OUT_PATH="$MCP_PATH" \
  "$NODE_BIN" --input-type=module -e '
    import fs from "node:fs";
    const cfg = {
      mcpServers: {
        colab_train: {
          command: process.env.MCP_NODE,
          args: [process.env.MCP_SERVER_PATH],
          env: {
            COLAB_PROJECT: process.env.MCP_PROJECT_ID,
            GCLOUD_CMD: process.env.MCP_GCLOUD_CMD,
          },
        },
      },
    };
    fs.writeFileSync(process.env.MCP_OUT_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  '
fi

printf "[3/3] Done! Installed 'colab-train' into %s\n\n" "$PLUGIN_DIR"
cat <<EOF
Next steps:
  1. Restart Antigravity or reload plugins to load 'colab-train'.
  2. If you have not authorized Application Default Credentials yet, run:
       gcloud auth application-default login --launch-browser \\
         --client-id-file="<PATH_TO_client_secret.json>" \\
         --scopes="https://www.googleapis.com/auth/colaboratory,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive,openid,https://www.googleapis.com/auth/userinfo.email"
       gcloud auth application-default set-quota-project "$PROJECT_ID"
  3. (Optional) Verify offline tests from the repository root:
       npm test
EOF
