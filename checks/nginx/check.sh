#!/usr/bin/env bash
# checks/nginx/check.sh - nginx 反代网关健康巡检
#
# 用法:
#   ./checks/nginx/check.sh             巡检 hosts.conf 中的全部网关
#   ./checks/nginx/check.sh lab-proxy   只巡检指定网关(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/nginx/check.sh   追加 ssh 参数
#
# 检查项: nginx / nginx-ui 服务, 监听端口,
#         proxy_pass 直连后端 + upstream 成员 TCP 可达性,
#         精确 server_name 站点 HTTP 状态(捕获死后端/通配块 404)
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
FORMAT="text"
[ "${1:-}" = "--format=jsonl" ] && { FORMAT="jsonl"; shift; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"
DISK_FAIL_PCT="${DISK_FAIL_PCT:-90}"
LOAD_WARN_FACTOR="${LOAD_WARN_FACTOR:-2}" # load1 > nproc * 该系数 告警

SSH_OPTS="${SSH_OPTS:--o ConnectTimeout=8 -o BatchMode=yes -o ControlPath=none}"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
TARGET_WORST=0
TARGET_ERROR=""
CURRENT_TARGET=""
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }

status_of() {
  case "$1" in
    2) printf 'fail' ;;
    1) printf 'warn' ;;
    *) printf 'ok' ;;
  esac
}

json_escape() {
  awk 'BEGIN { ORS="" } { gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); gsub(/\r/, "\\r"); printf "%s", $0 }'
}

emit_event() {
  [ "$FORMAT" = "jsonl" ] || return 0
  printf '%s\n' "$1"
}

note() {
  if [ "$FORMAT" = "jsonl" ]; then
    local target_json message_json
    target_json="$(printf '%s' "$CURRENT_TARGET" | json_escape)"
    message_json="$(printf '%s' "$1" | json_escape)"
    emit_event "{\"schemaVersion\":2,\"type\":\"note\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"message\":\"$message_json\"}"
  else
    printf '%b\n' "  ${C_DIM}$1${C_RST}"
  fi
}

resource_id() {
  printf 'gateway-%s-%s' "$CURRENT_TARGET" "$1" | sed 's/[^A-Za-z0-9_.-]/-/g'
}

emit_endpoint_relation() {
  [ "$FORMAT" = "jsonl" ] || return 0
  local kind="$1" name="$2" host="$3" port="$4" state="$5" url="$6" status resource relation protocol
  protocol="http"
  case "$url" in https://*) protocol="https" ;; esac
  status="ok"
  [ "$state" != "up" ] && status="warn"
  resource="$(resource_id "$kind-$name-$host-$port")"
  relation="${resource}-via"
  local target_json resource_json relation_json host_json name_json url_json kind_json state_json
  target_json="$(printf '%s' "$CURRENT_TARGET" | json_escape)"
  resource_json="$(printf '%s' "$resource" | json_escape)"
  relation_json="$(printf '%s' "$relation" | json_escape)"
  host_json="$(printf '%s' "$host" | json_escape)"
  name_json="$(printf '%s' "$name" | json_escape)"
  url_json="$(printf '%s' "$url" | json_escape)"
  kind_json="$(printf '%s' "$kind" | json_escape)"
  state_json="$(printf '%s' "$state" | json_escape)"
  emit_event "{\"schemaVersion\":2,\"type\":\"endpoint_observed\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"resourceId\":\"$resource_json\",\"resourceType\":\"gateway_endpoint\",\"endpoint\":{\"protocol\":\"$protocol\",\"host\":\"$host_json\",\"port\":$port},\"evidence\":{\"kind\":\"$kind_json\",\"name\":\"$name_json\",\"url\":\"$url_json\",\"state\":\"$state_json\"}}"
  emit_event "{\"schemaVersion\":2,\"type\":\"relation_observed\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"resourceId\":\"$relation_json\",\"relationFrom\":\"$target_json\",\"relationTo\":\"$resource_json\",\"status\":\"$status\",\"evidence\":{\"kind\":\"$kind_json\",\"name\":\"$name_json\",\"url\":\"$url_json\",\"state\":\"$state_json\"}}"
}

begin_target() {
  CURRENT_TARGET="$1"
  TARGET_WORST=0
  TARGET_ERROR=""
  if [ "$FORMAT" = "jsonl" ]; then
    emit_event "{\"schemaVersion\":2,\"type\":\"target_start\",\"observedAt\":\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\",\"module\":\"nginx\",\"collectorTarget\":\"$(printf '%s' "$CURRENT_TARGET" | json_escape)\"}"
  else
    local loc="$2"
    [ -n "$loc" ] && loc=" ($loc)"
    printf '\n== %s%s ==\n' "$CURRENT_TARGET" "$loc"
  fi
}

end_target() {
  [ "$FORMAT" = "jsonl" ] || return 0
  local status error_json target_json
  status="$(status_of "$TARGET_WORST")"
  target_json="$(printf '%s' "$CURRENT_TARGET" | json_escape)"
  error_json="null"
  [ -n "$TARGET_ERROR" ] && error_json="\"$(printf '%s' "$TARGET_ERROR" | json_escape)\""
  emit_event "{\"schemaVersion\":2,\"type\":\"target_end\",\"observedAt\":\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"status\":\"$status\",\"error\":$error_json}"
  CURRENT_TARGET=""
}

mark() {
  local level="$1" label="$2" value="$3"
  bump "$level"
  [ "$level" -gt "$TARGET_WORST" ] && TARGET_WORST="$level"
  if [ "$FORMAT" = "jsonl" ]; then
    local target_json label_json value_json
    target_json="$(printf '%s' "$CURRENT_TARGET" | json_escape)"
    label_json="$(printf '%s' "$label" | json_escape)"
    value_json="$(printf '%s' "$value" | json_escape)"
    emit_event "{\"schemaVersion\":2,\"type\":\"check\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"checkId\":\"nginx.${CURRENT_TARGET}.${label}\",\"status\":\"$(status_of "$level")\",\"label\":\"$label_json\",\"message\":\"$value_json\"}"
  else
    nestwatch_mark 14 "$@"
  fi
}

location_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$HOSTS_FILE"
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
echo "TOP_CPU=$(ps aux --sort=-%cpu 2>/dev/null | awk 'NR==2{sub(/.*\//,"",$11); printf "%s %.0f", $11, $3}')"
# ---- nginx ----
echo "NGINX_SVC=$(systemctl is-active nginx 2>/dev/null)"
echo "NGINX_VER=$(nginx -v 2>&1 | awk -F/ '{print $2; exit}')"
echo "NGINX_TEST=$(nginx -t 2>&1 | grep -c 'syntax is ok')"
ss -lnt 2>/dev/null | grep -q ':80 '  && echo "LISTEN80=1"  || echo "LISTEN80=0"
ss -lnt 2>/dev/null | grep -q ':443 ' && echo "LISTEN443=1" || echo "LISTEN443=0"
echo "SERVER_BLOCKS=$(grep -rhE 'server_name ' /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null | grep -v 'server_name localhost' | grep -cE 'server_name ')"
# ---- nginx-ui ----
echo "NGINXUI_SVC=$(systemctl is-active nginx-ui 2>/dev/null)"
ss -lnt 2>/dev/null | grep -q ':9000 ' && echo "NGINXUI_PORT=1" || echo "NGINXUI_PORT=0"
# ---- 直连后端 TCP 探测(解析 proxy_pass 中的 IP:port) ----
grep -rhoE 'proxy_pass\s+http://[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+' \
  /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null \
  | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+' | sort -u \
  | while IFS= read -r target; do
      host="${target%%:*}"; port="${target##*:}"
      if nc -z -w 2 "$host" "$port" 2>/dev/null; then
        echo "BACKEND=$target,up"
      else
        echo "BACKEND=$target,down"
      fi
    done
# ---- upstream 成员 TCP 探测(nginx -T 全量配置) ----
nginx -T 2>/dev/null | awk '
  /^upstream /{name=$2; next}
  name && /^[[:space:]]*server[[:space:]]/{
    t=$2; gsub(/;/,"",t)
    if (t ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+$/) print "UMEMBER=" name "," t
    next
  }
  /^}/{name=""}
' | sort -u | while IFS= read -r umline; do
    um="${umline#UMEMBER=}"
    uname="${um%%,*}"; target="${um#*,}"
    uhost="${target%%:*}"; uport="${target##*:}"
    if nc -z -w 2 "$uhost" "$uport" 2>/dev/null; then
      echo "UPSTREAM=$uname,$target,up"
    else
      echo "UPSTREAM=$uname,$target,down"
    fi
  done
# ---- 站点 HTTP 探测(精确 server_name, 跳过通配/localhost) ----
nginx -T 2>/dev/null | grep -oE 'server_name [^;]+' \
  | awk '{for(i=2;i<=NF;i++) if ($i !~ /^\*/ && $i != "localhost" && $i != "_") print "SNAME=" $i}' \
  | sort -u | while IFS= read -r snline; do
      s="${snline#SNAME=}"
      code=$(curl -sk -m 3 -o /dev/null -w '%{http_code}' -H "Host: $s" https://127.0.0.1/ 2>/dev/null)
      [ "$code" = "000" ] && \
        code=$(curl -s -m 3 -o /dev/null -w '%{http_code}' -H "Host: $s" http://127.0.0.1/ 2>/dev/null)
      echo "SITE=$s,$code"
    done
echo "COLLECT_DONE=1"
EOS

check_host() {
  local host="$1" loc
  loc="$(location_of "$host")"
  begin_target "$host" "$loc"

  local out
  if ! out="$(printf '%s\n' "$REMOTE_SCRIPT" | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SSH_OPTS "$host" 'sh -s' 2>/dev/null)"; then
    mark 2 "ssh" "无法连接或采集失败"
    TARGET_ERROR="ssh_unreachable"
    end_target
    return
  fi
  if ! printf '%s\n' "$out" | grep -q '^COLLECT_DONE=1$'; then
    mark 2 "ssh" "无法连接或采集失败"
    TARGET_ERROR="collector_error"
    end_target
    return
  fi
  mark 0 "ssh" "连接正常"

  get() { printf '%s\n' "$out" | awk -F= -v k="$1" '$1==k{sub("^"k"=","",$0); print; exit}'; }

  local uptime_s load1 nproc mem_t mem_a root_pct top_cpu \
        nginx_svc nginx_ver nginx_test listen80 listen443 \
        nginxui_svc nginxui_port server_blocks
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"; root_pct="$(get ROOT_PCT)"
  top_cpu="$(get TOP_CPU)"
  nginx_svc="$(get NGINX_SVC)"; nginx_ver="$(get NGINX_VER)"; nginx_test="$(get NGINX_TEST)"
  listen80="$(get LISTEN80)"; listen443="$(get LISTEN443)"
  nginxui_svc="$(get NGINXUI_SVC)"; nginxui_port="$(get NGINXUI_PORT)"
  server_blocks="$(get SERVER_BLOCKS)"

  [ -n "$uptime_s" ] && note "uptime: $((uptime_s/86400)) 天 $((uptime_s%86400/3600)) 小时"
  [ -n "$top_cpu" ] && note "top cpu: ${top_cpu}%"

  # load
  if [ -n "$load1" ] && [ -n "$nproc" ] && [ "$nproc" -gt 0 ]; then
    awk -v l="$load1" -v n="$nproc" -v f="$LOAD_WARN_FACTOR" 'BEGIN{exit !(l > n*f)}' \
      && mark 1 "load" "$load1 (nproc=$nproc)" \
      || mark 0 "load" "$load1 (nproc=$nproc)"
  fi

  # memory
  if [ -n "$mem_t" ] && [ "$mem_t" -gt 0 ] && [ "$mem_a" ]; then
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

  # nginx
  if [ "$nginx_svc" = "active" ]; then
    mark 0 "nginx" "运行中${nginx_ver:+, $nginx_ver} (${server_blocks:-0} 个 server 块)"
  else
    mark 2 "nginx" "服务 $nginx_svc"
  fi
  if [ "$nginx_test" = "1" ]; then
    mark 0 "nginx -t" "配置语法正常"
  elif [ -n "$nginx_test" ]; then
    mark 2 "nginx -t" "配置语法错误"
    if [ "$FORMAT" = "jsonl" ]; then
      local target_json gateway_json
      target_json="$(printf '%s' "$CURRENT_TARGET" | json_escape)"
      gateway_json="$(resource_id gateway | json_escape)"
      emit_event "{\"schemaVersion\":2,\"type\":\"service_status\",\"module\":\"nginx\",\"collectorTarget\":\"$target_json\",\"resourceId\":\"$gateway_json\",\"resourceType\":\"gateway\",\"status\":\"fail\",\"evidence\":{\"check\":\"nginx -t\",\"state\":\"config_error\"}}"
    fi
  fi
  if [ "$listen80" = "1" ] && [ "$listen443" = "1" ]; then
    mark 0 "监听 80/443" "http/https 均正常"
  else
    mark 2 "监听 80/443" "80=$listen80 443=$listen443"
  fi

  # nginx-ui
  if [ "$nginxui_svc" = "active" ]; then
    mark 0 "nginx-ui" "运行中${nginxui_port:+, 9000 端口监听}"
  elif [ -n "$nginxui_svc" ]; then
    mark 1 "nginx-ui" "服务 $nginxui_svc"
  fi

  # 直连后端可达性
  local bline btarget bstatus up_count down_count down_list
  up_count=0; down_count=0; down_list=""
  while IFS= read -r bline; do
    [ -z "$bline" ] && continue
    bline="${bline#BACKEND=}"
    btarget="${bline%%,*}"; bstatus="${bline#*,}"
    if [ "$bstatus" = "up" ]; then
      up_count=$((up_count + 1))
    else
      down_count=$((down_count + 1))
      down_list="${down_list}${btarget} "
    fi
  done < <(printf '%s\n' "$out" | grep '^BACKEND=')

  if [ "$down_count" -gt 0 ]; then
    mark 1 "后端可达" "${up_count} up / ${down_count} down: ${down_list%, }"
  elif [ "$up_count" -gt 0 ]; then
    mark 0 "后端可达" "${up_count}/${up_count} 全部可达"
  fi

  if [ "$nginx_test" = "1" ]; then
    local bobs bname btarget_b bhost_b bport_b bstate_b
    while IFS= read -r bobs; do
      [ -z "$bobs" ] && continue
      bobs="${bobs#BACKEND=}"
      btarget_b="${bobs%%,*}"; bstate_b="${bobs##*,}"
      bhost_b="${btarget_b%%:*}"; bport_b="${btarget_b##*:}"
      [ -n "$bhost_b" ] && [ -n "$bport_b" ] && emit_endpoint_relation "backend" "backend" "$bhost_b" "$bport_b" "$bstate_b" "http://$bhost_b:$bport_b"
    done < <(printf '%s\n' "$out" | grep '^BACKEND=')
  fi

  # upstream 成员可达性(k3s / backend_server 等)
  local uline uname utarget ustatus u_up u_down u_down_list
  u_up=0; u_down=0; u_down_list=""
  while IFS= read -r uline; do
    [ -z "$uline" ] && continue
    uline="${uline#UPSTREAM=}"
    uname="${uline%%,*}"; uline="${uline#*,}"
    utarget="${uline%%,*}"; ustatus="${uline#*,}"
    if [ "$ustatus" = "up" ]; then
      u_up=$((u_up + 1))
    else
      u_down=$((u_down + 1))
      u_down_list="${u_down_list}${uname}:${utarget} "
    fi
  done < <(printf '%s\n' "$out" | grep '^UPSTREAM=')

  if [ "$u_down" -gt 0 ]; then
    mark 1 "upstream" "${u_up} up / ${u_down} down: ${u_down_list%, }"
  elif [ "$u_up" -gt 0 ]; then
    mark 0 "upstream" "${u_up} 个成员全部可达"
  fi

  if [ "$nginx_test" = "1" ]; then
    local uobs uname_u utarget_u uhost_u uport_u ustate_u
    while IFS= read -r uobs; do
      [ -z "$uobs" ] && continue
      uobs="${uobs#UPSTREAM=}"
      uname_u="${uobs%%,*}"; uobs="${uobs#*,}"
      utarget_u="${uobs%%,*}"; ustate_u="${uobs##*,}"
      uhost_u="${utarget_u%%:*}"; uport_u="${utarget_u##*:}"
      [ -n "$uname_u" ] && [ -n "$uhost_u" ] && [ -n "$uport_u" ] && emit_endpoint_relation "upstream" "$uname_u" "$uhost_u" "$uport_u" "$ustate_u" "http://$uhost_u:$uport_u"
    done < <(printf '%s\n' "$out" | grep '^UPSTREAM=')
  fi

  # 站点 HTTP 状态
  local sline sname scode s_good s_bad
  s_good=0; s_bad=""
  while IFS= read -r sline; do
    [ -z "$sline" ] && continue
    sline="${sline#SITE=}"
    sname="${sline%%,*}"; scode="${sline#*,}"
    case "$scode" in
      200|201|202|204|206|301|302|303|304|307|308|401|403)
        s_good=$((s_good + 1)) ;;
      *)
        s_bad="${s_bad}${sname}:${scode} " ;;
    esac
  done < <(printf '%s\n' "$out" | grep '^SITE=')

  if [ -n "$s_bad" ]; then
    mark 1 "站点 http" "异常: ${s_bad%, }"
  elif [ "$s_good" -gt 0 ]; then
    mark 0 "站点 http" "${s_good} 个站点响应正常"
  fi

  if [ "$nginx_test" = "1" ]; then
    local sobs sname_o scode_o sstate_o
    while IFS= read -r sobs; do
      [ -z "$sobs" ] && continue
      sobs="${sobs#SITE=}"
      sname_o="${sobs%%,*}"; scode_o="${sobs##*,}"
      sstate_o="down"
      case "$scode_o" in
        200|201|202|204|206|301|302|303|304|307|308|401|403) sstate_o="up" ;;
      esac
      [ -n "$sname_o" ] && emit_endpoint_relation "site" "$sname_o" "$sname_o" 443 "$sstate_o" "https://$sname_o/"
    done < <(printf '%s\n' "$out" | grep '^SITE=')
  fi

  end_target
}

main() {
  local hosts=()
  if [ "$#" -gt 0 ]; then
    hosts=("$@")
  else
    [ -f "$HOSTS_FILE" ] || { echo "缺少 $HOSTS_FILE"; exit 2; }
    while IFS=$'\t' read -r h _; do
      case "$h" in ''|\#*) continue;; esac
      hosts+=("$h")
    done < "$HOSTS_FILE"
  fi

  if [ "$FORMAT" = "jsonl" ]; then
    emit_event '{"schemaVersion":2,"type":"module_start","module":"nginx"}'
  else
    echo "nginx 网关巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  fi
  local h
  for h in "${hosts[@]}"; do check_host "$h"; done

  if [ "$FORMAT" = "jsonl" ]; then
    emit_event "{\"schemaVersion\":2,\"type\":\"module_end\",\"module\":\"nginx\",\"status\":\"$(status_of "$WORST")\",\"exitCode\":$WORST,\"error\":null}"
  else
    echo
    case "$WORST" in
      2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
      1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
      *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
    esac
  fi
  return "$WORST"
}

main "$@"
