#!/usr/bin/env bash
# checks/adguard-home/check.sh - DNS 服务器(AdGuard Home)健康巡检
#
# 用法:
#   ./checks/adguard-home/check.sh            巡检 servers.conf 中的全部服务器
#   ./checks/adguard-home/check.sh lab-dns    只巡检指定服务器(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/adguard-home/check.sh   追加 ssh 参数
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVERS_FILE="$SCRIPT_DIR/servers.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" adguard-home "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"
DISK_FAIL_PCT="${DISK_FAIL_PCT:-90}"

SSH_OPTS="${SSH_OPTS:--o ConnectTimeout=8 -o BatchMode=yes -o ControlPath=none}"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }

mark() { nestwatch_mark 14 "$@"; }

location_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$SERVERS_FILE"
}

# ---- 远端采集脚本(POSIX sh) ----
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
echo "MEM_TOTAL_KB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "MEM_AVAIL_KB=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)"
echo "ROOT_PCT=$(df / | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
# ---- AdGuard Home ----
pid=$(pidof AdGuardHome 2>/dev/null | awk '{print $1}')
if [ -n "$pid" ]; then
  echo "AGH_RUN=1"
  exe=$(readlink /proc/$pid/exe 2>/dev/null)
  [ -n "$exe" ] && echo "AGH_VER=$("$exe" --version 2>/dev/null | awk -F'version ' '{print $2}')"
else
  echo "AGH_RUN=0"
fi
echo "AGH_LISTEN=$(ss -lntup 2>/dev/null | grep -c AdGuardHome)"
ss -lntup 2>/dev/null | grep AdGuardHome | grep -q ':53 ' && echo "AGH_DNS53=1" || echo "AGH_DNS53=0"
ss -lntup 2>/dev/null | grep AdGuardHome | grep -q ':853 ' && echo "AGH_DOT=1" || echo "AGH_DOT=0"
cfg=$(ls /opt/AdGuardHome/AdGuardHome.yaml /etc/AdGuardHome/AdGuardHome.yaml 2>/dev/null | head -1)
if [ -n "$cfg" ]; then
  wport=$(awk '$1=="address:"{split($2,a,":"); print a[2]; exit}' "$cfg")
  if [ -n "$wport" ]; then
    echo "AGH_WEB_PORT=$wport"
    echo "AGH_WEB_CODE=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$wport/" 2>/dev/null)"
  fi
  # ---- 配置实读(只读): 上游/bootstrap/重定向 ----
  echo "AGH_UPSTREAMS=$(awk '$1=="upstream_dns:"{f=1;next} f&&$1=="-"{printf "%s ",$2;next} f{exit}' "$cfg")"
  echo "AGH_BOOTSTRAP=$(awk '$1=="bootstrap_dns:"{f=1;next} f&&$1=="-"{printf "%s ",$2;next} f{exit}' "$cfg")"
  awk '$1=="rewrites:"{f=1;next} f&&$1=="-"&&$2=="domain:"{d=$3;next} f&&$1=="answer:"{print "AGH_REWRITE=" d "=" $2;next} f{exit}' "$cfg"
fi
echo "COLLECT_DONE=1"
EOS

check_server() {
  local host="$1" loc
  loc="$(location_of "$host")"
  [ -n "$loc" ] && loc=" ($loc)"
  nestwatch_target_start "$host" "$loc"

  local out
  if ! out="$(printf '%s\n' "$REMOTE_SCRIPT" | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SSH_OPTS "$host" 'sh -s' 2>/dev/null)"; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "ssh_unreachable"
    return
  fi
  if ! printf '%s\n' "$out" | grep -q '^COLLECT_DONE=1$'; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "collector_error"
    return
  fi
  mark 0 "ssh" "连接正常"

  get() { printf '%s\n' "$out" | awk -F= -v k="$1" '$1==k{sub("^"k"=","",$0); print; exit}'; }

  local uptime_s load1 nproc mem_t mem_a root_pct \
        agh_run agh_ver agh_listen agh_dns53 agh_dot agh_web_port agh_web_code
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"; root_pct="$(get ROOT_PCT)"
  agh_run="$(get AGH_RUN)"; agh_ver="$(get AGH_VER)"; agh_listen="$(get AGH_LISTEN)"
  agh_dns53="$(get AGH_DNS53)"; agh_dot="$(get AGH_DOT)"
  agh_web_port="$(get AGH_WEB_PORT)"; agh_web_code="$(get AGH_WEB_CODE)"

  # LXC 容器 /proc/loadavg 反映宿主机负载, load 只作展示不告警
  [ -n "$uptime_s" ] && \
    printf '%b\n' "  ${C_DIM}uptime: $((uptime_s/86400)) 天 $((uptime_s%86400/3600)) 小时 | load: ${load1:-?} (nproc=${nproc:-?}, LXC 含宿主机负载)${C_RST}"

  # memory
  if [ -n "$mem_t" ] && [ "$mem_t" -gt 0 ] && [ -n "$mem_a" ]; then
    local pct=$((mem_a * 100 / mem_t))
    [ "$pct" -lt "$MEM_WARN_PCT" ] \
      && mark 1 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)" \
      || mark 0 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)"
  fi

  # root disk
  if [ -n "$root_pct" ]; then
    if   [ "$root_pct" -ge "$DISK_FAIL_PCT" ]; then mark 2 "disk /" "${root_pct}% 已用"
    elif [ "$root_pct" -ge "$DISK_WARN_PCT" ]; then mark 1 "disk /" "${root_pct}% 已用"
    else mark 0 "disk /" "${root_pct}% 已用"; fi
  fi

  # AdGuard Home
  if [ "$agh_run" != "1" ]; then
    mark 2 "adguard" "进程未运行"
    return
  fi
  mark 0 "adguard" "运行中${agh_ver:+, $agh_ver} (监听 ${agh_listen:-0} 个端口)"
  if [ "$agh_dns53" = "1" ]; then
    mark 0 "监听 53" "DNS tcp/udp 正常${agh_dot:+, DoT 853 $([ "$agh_dot" = 1 ] && echo 开 || echo 关)}"
  else
    mark 2 "监听 53" "DNS 端口未监听"
  fi
  if [ -n "$agh_web_port" ]; then
    case "$agh_web_code" in
      200|301|302|307) mark 0 "web 管理" "http :$agh_web_port 返回 $agh_web_code" ;;
      "") mark 1 "web 管理" "http :$agh_web_port 无响应" ;;
      *) mark 1 "web 管理" "http :$agh_web_port 返回 $agh_web_code" ;;
    esac
  fi

  # AdGuard Home 配置实读(信息级, 取不到不告警)
  local agh_up agh_boot rw_n
  agh_up="$(get AGH_UPSTREAMS)"; agh_boot="$(get AGH_BOOTSTRAP)"
  agh_up="${agh_up% }"; agh_boot="${agh_boot% }"
  [ -n "$agh_up" ] && mark 0 "上游 DNS" "$agh_up"
  [ -n "$agh_boot" ] && mark 0 "bootstrap" "$agh_boot"
  rw_n="$(printf '%s\n' "$out" | grep -c '^AGH_REWRITE=')"
  if [ "$rw_n" -gt 0 ]; then
    mark 0 "重定向" "${rw_n} 条规则"
    local rw_rule rw_domain rw_answer
    while IFS= read -r rw_rule; do
      rw_rule="${rw_rule#AGH_REWRITE=}"
      rw_domain="${rw_rule%%=*}"; rw_answer="${rw_rule#*=}"
      mark 0 "重定向规则" "$rw_domain = $rw_answer" "rewrite $rw_domain=$rw_answer"
    done < <(printf '%s\n' "$out" | grep '^AGH_REWRITE=')
  fi

  # 本机功能测试: 直接向服务器发起 DNS 查询
  local ip
  ip="$(ssh -G "$host" 2>/dev/null | awk '/^hostname /{print $2; exit}')"
  if [ -n "$ip" ]; then
    if nslookup -timeout=5 -retry=1 www.baidu.com "$ip" >/dev/null 2>&1; then
      mark 0 "dns 查询" "$ip 解析正常 (udp 53)"
    else
      mark 2 "dns 查询" "$ip 查询失败"
    fi
  fi
}

main() {
  local hosts=()
  if [ "$#" -gt 0 ]; then
    hosts=("$@")
  else
    [ -f "$SERVERS_FILE" ] || { echo "缺少 $SERVERS_FILE"; exit 2; }
    while IFS=$'\t' read -r h _; do
      case "$h" in ''|\#*) continue;; esac
      hosts+=("$h")
    done < "$SERVERS_FILE"
  fi

  echo "DNS 服务器巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  local h
  for h in "${hosts[@]}"; do check_server "$h"; nestwatch_target_end "$h"; done

  echo
  case "$WORST" in
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
