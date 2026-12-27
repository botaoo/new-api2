#!/usr/bin/env bash
set -euo pipefail

# ./deploy-cloud.sh 一键构建、上传、更新 New API。PostgreSQL 和 Redis 由宿主机提供。
# 首次迁库可分两步执行，先 --stage 上传，完成迁库后再 --activate 镜像名。
# 连接串和会话密钥仅保存在云端 ~/.config/new-api/runtime.env。
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${SERVER_USER:-ubuntu}@${SERVER_HOST:-106.54.173.159}"
SERVER_PASSWORD="${SERVER_PASSWORD:-Vsr1234!}"
REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/new-api}"
IMAGE="new-api:cloud-$(date +%Y%m%d%H%M%S)-$$"
MODE="${1:-}"

die() { printf '[deploy] %s\n' "$*" >&2; exit 1; }
case "$MODE" in
  ''|--stage) [[ $# -le 1 ]] || die "参数过多" ;;
  --activate)
    [[ $# == 2 && $2 =~ ^new-api:cloud-[0-9]{14}-[0-9]+$ ]] || die "请提供 --stage 输出的镜像名"
    IMAGE="$2"
    ;;
  *) die "用法 ./deploy-cloud.sh [--stage | --activate 镜像名]" ;;
esac
[[ "$REMOTE_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "部署路径无效"

WORK_DIR="$(mktemp -d /tmp/new-api-cloud.XXXXXXXX)"
SSH_OPTIONS=(-T -p "${SERVER_PORT:-22}" -o ControlMaster=no
  -o "ControlPath=$WORK_DIR/ssh.sock" -o ConnectTimeout=15 -o ServerAliveInterval=30)
SSH_OPTIONS+=(-o PreferredAuthentications=password -o PubkeyAuthentication=no
  -o StrictHostKeyChecking=accept-new)
SCP_OPTIONS=(-P "${SERVER_PORT:-22}" -o ControlMaster=no
  -o "ControlPath=$WORK_DIR/ssh.sock" -o ConnectTimeout=15 -o ServerAliveInterval=30
  -o PreferredAuthentications=password -o PubkeyAuthentication=no
  -o StrictHostKeyChecking=accept-new)

run_with_password() {
  local command_name="$1"
  shift
  local -a expect_env=("SERVER_PASSWORD=$SERVER_PASSWORD" "EXPECT_COMMAND=$command_name" "EXPECT_ARG_COUNT=$#")
  local index=0 argument
  for argument in "$@"; do
    expect_env+=("EXPECT_ARG_$index=$argument")
    ((index += 1))
  done
  env "${expect_env[@]}" expect -c '
    set timeout -1
    log_user 0
    set password $env(SERVER_PASSWORD)
    set command $env(EXPECT_COMMAND)
    set args {}
    for {set index 0} {$index < $env(EXPECT_ARG_COUNT)} {incr index} {
      set argument_name "EXPECT_ARG_$index"
      lappend args [set env($argument_name)]
    }
    spawn -noecho $command {*}$args
    expect {
      -re "(?i)(password|passphrase).*:" {
        send -- "$password\r"
        exp_continue
      }
      eof {
        if {[info exists expect_out(buffer)]} {
          send_user -- $expect_out(buffer)
        }
      }
    }
    catch wait result
    exit [lindex $result 3]
  ' "$command_name" "$@"
}
ssh_remote() { run_with_password ssh "${SSH_OPTIONS[@]}" "$TARGET" "$@"; }
scp_remote() { run_with_password scp "${SCP_OPTIONS[@]}" "$@"; }
cleanup() {
  run_with_password ssh "${SSH_OPTIONS[@]}" -O exit "$TARGET" >/dev/null 2>&1 || true
  rm -rf -- "$WORK_DIR"
}
trap cleanup EXIT

echo "[deploy] 检查 $TARGET 的 Docker 环境"
command -v expect >/dev/null 2>&1 || die "缺少 expect，无法进行 SSH 密码登录"
command -v scp >/dev/null 2>&1 || die "缺少 scp"
command -v base64 >/dev/null 2>&1 || die "缺少 base64"
if ssh_remote 'docker info >/dev/null 2>&1'; then
  REMOTE_DOCKER=docker
elif ssh_remote 'sudo -n docker info >/dev/null 2>&1'; then
  REMOTE_DOCKER="sudo -n docker"
else
  die "无法使用远端 Docker，请检查 SSH 和 Docker 权限"
fi

if [[ "$MODE" != --activate ]]; then
  SERVER_ARCH="$(ssh_remote 'uname -m' | tr -d '\r' | awk 'NF { value=$NF } END { print value }')"
  case "$SERVER_ARCH" in
    x86_64|amd64) PLATFORM=linux/amd64 ;;
    aarch64|arm64) PLATFORM=linux/arm64 ;;
    *) die "无法确定服务器架构" ;;
  esac
  echo "[deploy] 从本地工作区构建 $IMAGE ($PLATFORM)"
  # 仅调整本次构建的下载源，沿用项目 Dockerfile 的构建和打包步骤。
  sed 's|^RUN go mod download$|RUN GOPROXY=https://goproxy.cn,direct go mod download|' \
    "$SCRIPT_DIR/Dockerfile" > "$WORK_DIR/Dockerfile"
  cat "$SCRIPT_DIR/.dockerignore" > "$WORK_DIR/Dockerfile.dockerignore"
  printf '\n.env\n.env.*\nweb/.env*\nnode_modules\n/data\n/logs\n*.docx\ndeploy*.sh\n' >> "$WORK_DIR/Dockerfile.dockerignore"
  docker build --network host --platform "$PLATFORM" -f "$WORK_DIR/Dockerfile" -t "$IMAGE" "$SCRIPT_DIR"
  echo "[deploy] 压缩并通过 SCP 上传镜像"
  ARCHIVE="$WORK_DIR/${IMAGE//:/-}.tar.gz"
  docker save "$IMAGE" | gzip -1 > "$ARCHIVE"
  REMOTE_ARCHIVE="$REMOTE_DIR/${IMAGE//:/-}.tar.gz"
  ssh_remote "mkdir -p '$REMOTE_DIR'"
  scp_remote "$ARCHIVE" "$TARGET:$REMOTE_ARCHIVE"
  ssh_remote "$REMOTE_DOCKER load < '$REMOTE_ARCHIVE' && rm -f '$REMOTE_ARCHIVE'"
  if [[ "$MODE" == --stage ]]; then
    echo "[deploy] 已上传，尚未切换。迁库后执行 ./deploy-cloud.sh --activate $IMAGE"
    exit 0
  fi
fi

# 当前源码包的 VERSION 为空，用目录中的发行版和镜像时间区分本地构建。
version=""
if [[ ! -s "$SCRIPT_DIR/VERSION" && ${SCRIPT_DIR##*/} =~ ^new-api-([0-9][0-9A-Za-z.-]+)$ ]]; then
  version="v${BASH_REMATCH[1]}+local.${IMAGE#new-api:cloud-}"
fi
REMOTE_SCRIPT_B64="$(base64 <<'REMOTE_SCRIPT' | tr -d '\n'
set -euo pipefail
dir="$1"
image="$2"
read -r -a docker_cmd <<< "$3"
version="$4"
docker_cli() { "${docker_cmd[@]}" "$@"; }

env_file="$HOME/.config/new-api/runtime.env"
[[ -s "$env_file" ]] || { echo "缺少云端 New API 运行配置 $env_file" >&2; exit 1; }
# 这台服务器的 Sub2API 使用 sub2api 库和 Redis DB 0。切换前验证独立连接。
python3 - "$env_file" <<'PY'
import os, pathlib, subprocess, sys
from urllib.parse import unquote, urlsplit
path = pathlib.Path(sys.argv[1])
if path.stat().st_mode & 0o077:
    sys.exit("New API 运行配置需设为仅所有者可读写")
env = dict(line.split("=", 1) for line in path.read_text().splitlines() if line and not line.startswith("#"))
pg = urlsplit(env["SQL_DSN"])
redis = urlsplit(env["REDIS_CONN_STRING"])
if (pg.scheme, pg.hostname, pg.port, pg.path, pg.username, pg.query) != ("postgresql", "127.0.0.1", 5432, "/new_api", "newapi_app", ""):
    sys.exit("PostgreSQL 必须使用宿主机独立库 new_api 和 newapi_app 角色")
if (redis.scheme, redis.hostname, redis.port, redis.path, redis.query) != ("redis", "127.0.0.1", 6379, "/1", ""):
    sys.exit("Redis 必须使用宿主机独立的 1 号库")
if env.get("LOG_SQL_DSN") or not env.get("SESSION_SECRET"):
    sys.exit("请核对 New API 日志库和会话密钥配置")
db = subprocess.check_output(["psql","-XAtw","-h",pg.hostname,"-p",str(pg.port),"-U",pg.username,"-d","new_api",
    "-c","select current_database(),current_user,to_regclass('public.users') is not null"],
    env=dict(os.environ, PGPASSWORD=unquote(pg.password or "")), text=True).strip()
if db != "new_api|newapi_app|t":
    sys.exit("目标数据库未完成迁移")
pong = subprocess.check_output(["redis-cli","-h",redis.hostname,"-p",str(redis.port),"-n","1","ping"],
    env=dict(os.environ, REDISCLI_AUTH=unquote(redis.password or "")), text=True).strip()
if pong != "PONG":
    sys.exit("Redis 1 号库连接失败")
PY
docker_cli image inspect "$image" >/dev/null
mkdir -p "$dir/data" "$dir/logs"
backup="new-api-rollback-$(date +%Y%m%d%H%M%S)-$$"
old_id="$(docker_cli ps -aq --no-trunc --filter 'name=^/new-api$')"
restore_previous() {
  trap - EXIT
  echo "切换失败，正在恢复 New API" >&2
  if [[ "$(docker_cli inspect -f '{{.Config.Image}}' new-api 2>/dev/null || true)" == "$image" ]]; then
    docker_cli rm -f new-api >/dev/null
  fi
  if [[ -n "$old_id" ]]; then
    if docker_cli inspect "$backup" >/dev/null 2>&1; then
      docker_cli rename "$old_id" new-api
    fi
    docker_cli update --restart="$old_restart" "$old_id" >/dev/null
    docker_cli start "$old_id" >/dev/null
    echo "已重新启动原 New API 容器" >&2
  fi
  exit 1
}
if [[ -n "$old_id" ]]; then
  old_restart="$(docker_cli inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$old_id")"
  [[ "$(docker_cli inspect -f '{{.Config.Image}}' "$old_id")" != "$image" ]] || { echo "当前容器已使用此镜像"; exit 0; }
fi
trap restore_previous EXIT
trap 'exit 1' HUP INT TERM
if [[ -n "$old_id" ]]; then
  docker_cli stop -t 130 "$old_id" >/dev/null
  docker_cli rename "$old_id" "$backup"
  docker_cli update --restart=no "$old_id" >/dev/null
fi
docker_cli run -d --name new-api --restart unless-stopped --network host -e "VERSION=$version" \
  --env-file "$env_file" -v "$dir/data:/data" -v "$dir/logs:/app/logs" \
  --health-cmd='wget -q -T 4 -t 1 -O - http://127.0.0.1:3000/api/status | grep -Eq "\"success\"[[:space:]]*:[[:space:]]*true"' \
  --health-start-period=30s --health-start-interval=3s --health-interval=30s --health-timeout=6s \
  "$image" --log-dir /app/logs >/dev/null
for ((i=0; i<45; i++)); do
  state="$(docker_cli inspect -f '{{.State.Health.Status}} {{.RestartCount}}' new-api)"
  if [[ "$state" == 'healthy 0' ]]; then
    trap - EXIT HUP INT TERM
    echo "[deploy] New API 健康检查通过，运行镜像 $image"
    if [[ -n "$old_id" ]]; then echo "[deploy] 已保留原容器 $backup"; fi
    exit 0
  fi
  [[ "$state" == 'starting 0' ]] || break
  sleep 2
done
echo "New API 健康检查失败" >&2
exit 1
REMOTE_SCRIPT
)"
ssh_remote "printf '%s' '$REMOTE_SCRIPT_B64' | base64 -d | bash -s -- '$REMOTE_DIR' '$IMAGE' '$REMOTE_DOCKER' '$version'"
