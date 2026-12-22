#!/usr/bin/env bash
# checks/openwrt/check.sh - OpenWrt 软路由健康巡检
#
# 用法:
#   ./checks/openwrt/check.sh                 巡检 hosts.conf 中的全部主机
#   ./checks/openwrt/check.sh lab-router      只巡检指定主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/openwrt/check.sh   追加 ssh 参数
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" openwrt "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
OVERLAY_WARN_PCT="${OVERLAY_WARN_PCT:-80}"
OVERLAY_FAIL_PCT="${OVERLAY_FAIL_PCT:-90}"
CONNTRACK_WARN_PCT="${CONNTRACK_WARN_PCT:-80}"
CONNTRACK_FAIL_PCT="${CONNTRACK_FAIL_PCT:-90}"
TEMP_WARN_C="${TEMP_WARN_C:-80}"
TEMP_FAIL_C="${TEMP_FAIL_C:-90}"
LOAD_WARN_FACTOR="${LOAD_WARN_FACTOR:-2}" # load1 > nproc * 该系数 告警
WG_STALE_S="${WG_STALE_S:-300}"           # keepalive 对端握手超过该秒数告警
NET_ERR_WARN="${NET_ERR_WARN:-0}"         # 物理网卡错误累计(rx/tx errs+fifo+frame+colls+carrier)超过该值告警
NET_ERR_FAIL="${NET_ERR_FAIL:-100}"       # 物理错误累计超过该值判 FAIL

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
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$HOSTS_FILE"
}

# ---- 远端采集脚本(BusyBox ash) ----
# 输出 KEY=VALUE, 单行一个指标
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
board=$(ubus call system board 2>/dev/null)
echo "MODEL=$(printf '%s' "$board" | jsonfilter -e '@.model' 2>/dev/null)"
echo "OPENWRT=$(printf '%s' "$board" | jsonfilter -e '@.release.description' 2>/dev/null)"
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(grep -c ^processor /proc/cpuinfo)"
mem_total=$(awk '/^MemTotal/{print $2}' /proc/meminfo)
mem_avail=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)
echo "MEM_TOTAL_KB=$mem_total"
echo "MEM_AVAIL_KB=${mem_avail:-0}"
echo "OVERLAY_PCT=$(df /overlay 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
wan=$(ubus call network.interface.wan status 2>/dev/null)
echo "WAN_UP=$(printf '%s' "$wan" | jsonfilter -e '@.up' 2>/dev/null)"
echo "WAN_IP=$(printf '%s' "$wan" | jsonfilter -e '@["ipv4-address"][0].address' 2>/dev/null)"
gw=$(ip route show default 2>/dev/null | awk '/^default/{print $3; exit}')
echo "WAN_GW=$gw"
if [ -n "$gw" ]; then
  r=$(ping -c 3 -W 2 "$gw" 2>/dev/null | awk -F'[/ ]' '/min\/avg\/max|round-trip/{print $7}')
  echo "PING_GW_MS=$r"
fi
r=$(ping -c 3 -W 2 223.5.5.5 2>/dev/null | awk -F'[/ ]' '/min\/avg\/max|round-trip/{print $7}')
echo "PING_NET_MS=$r"
if nslookup www.baidu.com >/dev/null 2>&1; then echo "DNS_OK=1"; else echo "DNS_OK=0"; fi
echo "CONNTRACK=$(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null)"
echo "CONNTRACK_MAX=$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null)"
# ---- WireGuard ----
if command -v wg >/dev/null 2>&1; then
  wifs=$(wg show interfaces 2>/dev/null)
  # 仅在 uci 配置了 wireguard 接口但无活动接口时才报告
  if [ -z "$wifs" ] && uci show network 2>/dev/null | grep -q '=wireguard'; then echo "WG_NONE=1"; fi
  now=$(date +%s)
  for wif in $wifs; do
    hs=$(wg show "$wif" latest-handshakes 2>/dev/null)
    aips=$(wg show "$wif" allowed-ips 2>/dev/null)
    total=$(printf '%s\n' "$hs" | grep -c .)
    kcount=0; stale=""
    for pk in $(wg show "$wif" persistent-keepalive 2>/dev/null | awk '$2!="off"{print $1}'); do
      ts=$(printf '%s\n' "$hs" | awk -v k="$pk" '$1==k{print $2}')
      ip=$(printf '%s\n' "$aips" | awk -v k="$pk" '$1==k{print $2}' | cut -d, -f1 | cut -d/ -f1)
      kcount=$((kcount+1))
      if [ "${ts:-0}" = "0" ]; then stale="$stale,${ip:-peer}(从未握手)"
      elif [ $((now - ts)) -gt WG_STALE ]; then stale="$stale,${ip:-peer}($((now - ts))s)"; fi
    done
    echo "WG_IFACE=$wif peers=$total keepalive=$kcount stale=${stale#,}"
  done
fi
# ---- 物理网卡错误统计(仅带 device 的物理接口) ----
for i in /sys/class/net/*; do
  [ -e "$i/device" ] || continue
  ifn=${i##*/}
  car=$(cat "$i/carrier" 2>/dev/null)
  rx_err=$(cat "$i/statistics/rx_errors" 2>/dev/null)
  tx_err=$(cat "$i/statistics/tx_errors" 2>/dev/null)
  rx_drp=$(cat "$i/statistics/rx_dropped" 2>/dev/null)
  tx_drp=$(cat "$i/statistics/tx_dropped" 2>/dev/null)
  rx_fifo=$(cat "$i/statistics/rx_fifo_errors" 2>/dev/null)
  tx_fifo=$(cat "$i/statistics/tx_fifo_errors" 2>/dev/null)
  rx_frm=$(cat "$i/statistics/rx_frame_errors" 2>/dev/null)
  tx_col=$(cat "$i/statistics/tx_collisions" 2>/dev/null)
  tx_car=$(cat "$i/statistics/tx_carrier_errors" 2>/dev/null)
  car=${car:-0}; rx_err=${rx_err:-0}; tx_err=${tx_err:-0}
  rx_drp=${rx_drp:-0}; tx_drp=${tx_drp:-0}
  rx_fifo=${rx_fifo:-0}; tx_fifo=${tx_fifo:-0}
  rx_frm=${rx_frm:-0}; tx_col=${tx_col:-0}; tx_car=${tx_car:-0}
  echo "NET_IFACE=$ifn carrier=$car rx_err=$rx_err tx_err=$tx_err rx_drop=$rx_drp tx_drop=$tx_drp fifo=$((rx_fifo+tx_fifo)) frame=$rx_frm colls=$tx_col carrier_err=$tx_car"
 done
# ---- mosdns ----
if [ -x /etc/init.d/mosdns ]; then
  echo "MOSDNS_UCI=$(uci -q get mosdns.config.enabled)"
  /etc/init.d/mosdns enabled && echo "MOSDNS_ENABLED=1" || echo "MOSDNS_ENABLED=0"
  ps w | grep 'mosdns start' | grep -v grep >/dev/null && echo "MOSDNS_RUN=1" || echo "MOSDNS_RUN=0"
  echo "MOSDNS_UDP=$(netstat -lnup 2>/dev/null | grep -c mosdns)"
  # 监听地址实读(只读): 逐行输出 mosdns 的 udp 监听 addr:port
  netstat -lnup 2>/dev/null | grep mosdns | awk '{print $4}' | sort -u | while read -r l; do
    echo "MOSDNS_LISTEN=$l"
  done
  # 配置实读(只读): 从 mosdns yaml 提取上游 addr
  msrc=""
  for f in /etc/mosdns/config_custom.yaml /etc/mosdns/config.yaml; do
    if [ -f "$f" ]; then msrc="$f"; break; fi
  done
  if [ -n "$msrc" ]; then
    echo "MOSDNS_UPSTREAM_SRC=$msrc"
    grep -E '^[[:space:]]*-?[[:space:]]*addr:' "$msrc" 2>/dev/null | awk '{v=$NF; gsub(/[",]/,"",v); print v}' | sort -u | while read -r a; do
      echo "MOSDNS_UPSTREAM=$a"
    done
  else
    echo "MOSDNS_UPSTREAM_SRC=none"
  fi
fi
# ---- DHCP DNS 下发(dnsmasq) ----
if [ -x /etc/init.d/dnsmasq ]; then
  dhcp_opts=$(uci -q get dhcp.lan.dhcp_option 2>/dev/null)
  dhcp_dns=""
  for o in $dhcp_opts; do
    case "$o" in 6,*) dhcp_dns="$dhcp_dns ${o#6,}" ;; esac
  done
  [ -n "$dhcp_dns" ] && echo "DHCP_DNS=${dhcp_dns# }"
  if netstat -lntup 2>/dev/null | grep dnsmasq | grep -q ':53 '; then
    echo "DNSMASQ_53=1"
  else
    echo "DNSMASQ_53=0"
  fi
fi
# ---- openclash ----
if [ -x /etc/init.d/openclash ]; then
  echo "OPENCLASH_UCI=$(uci -q get openclash.config.enable)"
  /etc/init.d/openclash enabled && echo "OPENCLASH_ENABLED=1" || echo "OPENCLASH_ENABLED=0"
  ps w | grep '/etc/openclash/clash' | grep -v grep >/dev/null && echo "OPENCLASH_RUN=1" || echo "OPENCLASH_RUN=0"
  ocport=$(uci -q get openclash.config.cn_port)
  if [ -n "$ocport" ]; then
    ocsec=$(uci -q get openclash.config.dashboard_password)
    echo "OPENCLASH_API=$(curl -m 5 -s -H "Authorization: Bearer $ocsec" "http://127.0.0.1:$ocport/version" 2>/dev/null)"
  fi
  mport=$(uci -q get openclash.config.mixed_port)
  if [ -n "$mport" ]; then
    auth=""
    if [ "$(uci -q get openclash.@authentication[0].enabled)" = "1" ]; then
      au=$(uci -q get openclash.@authentication[0].username)
      ap=$(uci -q get openclash.@authentication[0].password)
      [ -n "$au" ] && auth="--proxy-user $au:$ap"
    fi
    echo "OPENCLASH_PROXY=$(curl -m 8 -x "http://127.0.0.1:$mport" $auth -s -o /dev/null -w '%{http_code}' http://www.gstatic.com/generate_204 2>/dev/null)"
  fi
fi
tmax=""
for t in /sys/class/thermal/thermal_zone*/temp; do
  [ -r "$t" ] || continue
  v=$(cat "$t")
  [ -n "$tmax" ] && [ "$v" -le "$tmax" ] && continue
  tmax=$v
done
[ -n "$tmax" ] && echo "TEMP_MC=$tmax"
echo "COLLECT_DONE=1"
EOS

check_host() {
  local host="$1" loc
  loc="$(location_of "$host")"
  [ -n "$loc" ] && loc=" ($loc)"
  nestwatch_target_start "$host" "$loc"

  local out
  if ! out="$(printf 'WG_STALE=%s\n%s\n' "$WG_STALE_S" "$REMOTE_SCRIPT" | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SSH_OPTS "$host" 'sh -s' 2>/dev/null)"; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "ssh_unreachable"
    return
  fi
  if ! printf '%s\n' "$out" | grep -q '^COLLECT_DONE=1$'; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "collector_error"
    return
  fi
  mark 0 "ssh" "连接正常"

  get() { printf '%s\n' "$out" | awk -F= -v k="$1" '$1==k{sub("^"k"=","",$0); print; exit}'; }

  local model openwrt uptime_s load1 nproc mem_t mem_a ovl \
        wan_up wan_ip gw pgw pnet dns ct ctmax temp_mc
  model="$(get MODEL)"; openwrt="$(get OPENWRT)"
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"; ovl="$(get OVERLAY_PCT)"
  wan_up="$(get WAN_UP)"; wan_ip="$(get WAN_IP)"; gw="$(get WAN_GW)"
  pgw="$(get PING_GW_MS)"; pnet="$(get PING_NET_MS)"; dns="$(get DNS_OK)"
  ct="$(get CONNTRACK)"; ctmax="$(get CONNTRACK_MAX)"; temp_mc="$(get TEMP_MC)"

  printf '%b\n' "  ${C_DIM}${model:-unknown model} | ${openwrt:-unknown release}${C_RST}"
  [ -n "$uptime_s" ] && \
    printf '%b\n' "  ${C_DIM}uptime: $((uptime_s/86400)) 天 $((uptime_s%86400/3600)) 小时${C_RST}"

  # load
  if [ -n "$load1" ] && [ -n "$nproc" ] && [ "$nproc" -gt 0 ]; then
    awk -v l="$load1" -v n="$nproc" -v f="$LOAD_WARN_FACTOR" 'BEGIN{exit !(l > n*f)}' \
      && mark 1 "load" "$load1 (nproc=$nproc)" \
      || mark 0 "load" "$load1 (nproc=$nproc)"
  fi

  # memory
  if [ -n "$mem_t" ] && [ "$mem_t" -gt 0 ] && [ -n "$mem_a" ]; then
    local pct=$((mem_a * 100 / mem_t))
    [ "$pct" -lt "$MEM_WARN_PCT" ] \
      && mark 1 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)" \
      || mark 0 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)"
  fi

  # overlay
  if [ -n "$ovl" ]; then
    if   [ "$ovl" -ge "$OVERLAY_FAIL_PCT" ]; then mark 2 "overlay" "${ovl}% 已用"
    elif [ "$ovl" -ge "$OVERLAY_WARN_PCT" ]; then mark 1 "overlay" "${ovl}% 已用"
    else mark 0 "overlay" "${ovl}% 已用"; fi
  fi

  # wan
  if [ "$wan_up" = "true" ]; then
    mark 0 "wan" "up, ${wan_ip:-no-ip}${gw:+, gw $gw}"
  else
    mark 2 "wan" "down"
  fi

  # 连通性
  if [ -n "$gw" ]; then
    [ -n "$pgw" ] && mark 0 "ping gw" "${pgw} ms" || mark 2 "ping gw" "不可达 ($gw)"
  fi
  [ -n "$pnet" ] && mark 0 "ping net" "223.5.5.5 ${pnet} ms" || mark 2 "ping net" "公网不可达"
  [ "$dns" = "1" ] && mark 0 "dns" "解析正常" || mark 1 "dns" "解析失败"

  # WireGuard 组网
  if [ "$(get WG_NONE)" = "1" ]; then
    mark 1 "wireguard" "已安装 wg 但无活动接口"
  fi
  local wgline wif peers kcnt stale_e
  while IFS= read -r wgline; do
    [ -z "$wgline" ] && continue
    wif="$(printf '%s' "$wgline" | sed -n 's/^WG_IFACE=\([^ ]*\).*/\1/p')"
    peers="$(printf '%s' "$wgline" | sed -n 's/.* peers=\([0-9]*\).*/\1/p')"
    kcnt="$(printf '%s' "$wgline" | sed -n 's/.* keepalive=\([0-9]*\).*/\1/p')"
    stale_e="$(printf '%s' "$wgline" | sed -n 's/.* stale=\(.*\)/\1/p')"
    if [ -n "$stale_e" ]; then
      mark 1 "wg $wif" "$peers 个对端($kcnt 个 keepalive), 握手超时: $stale_e"
    else
      mark 0 "wg $wif" "$peers 个对端, $kcnt 个 keepalive 均正常"
    fi
  done < <(printf '%s\n' "$out" | grep '^WG_IFACE=')

  # 物理网卡错误统计
  local netline ifn car rxerr txerr rxdrop txdrop fifo frm colls carr terr drop_info
  while IFS= read -r netline; do
    [ -z "$netline" ] && continue
    ifn="$(printf '%s' "$netline" | sed -n 's/^NET_IFACE=\([^ ]*\).*/\1/p')"
    car="$(printf '%s' "$netline" | sed -n 's/.* carrier=\([0-9]*\).*/\1/p')"
    rxerr="$(printf '%s' "$netline" | sed -n 's/.* rx_err=\([0-9]*\).*/\1/p')"
    txerr="$(printf '%s' "$netline" | sed -n 's/.* tx_err=\([0-9]*\).*/\1/p')"
    rxdrop="$(printf '%s' "$netline" | sed -n 's/.* rx_drop=\([0-9]*\).*/\1/p')"
    txdrop="$(printf '%s' "$netline" | sed -n 's/.* tx_drop=\([0-9]*\).*/\1/p')"
    fifo="$(printf '%s' "$netline" | sed -n 's/.* fifo=\([0-9]*\).*/\1/p')"
    frm="$(printf '%s' "$netline" | sed -n 's/.* frame=\([0-9]*\).*/\1/p')"
    colls="$(printf '%s' "$netline" | sed -n 's/.* colls=\([0-9]*\).*/\1/p')"
    carr="$(printf '%s' "$netline" | sed -n 's/.* carrier_err=\([0-9]*\).*/\1/p')"
    rxerr=${rxerr:-0}; txerr=${txerr:-0}; rxdrop=${rxdrop:-0}; txdrop=${txdrop:-0}
    fifo=${fifo:-0}; frm=${frm:-0}; colls=${colls:-0}; carr=${carr:-0}; car=${car:-0}
    terr=$((rxerr + txerr + fifo + frm + colls + carr))
    drop_info=""
    { [ "$rxdrop" -gt 0 ] || [ "$txdrop" -gt 0 ]; } && drop_info=" (drop $rxdrop/$txdrop)"
    if [ "$car" = "0" ]; then
      mark 0 "net $ifn" "无链路(未插线)"
    elif [ "$terr" -eq 0 ]; then
      mark 0 "net $ifn" "RX/TX 无物理错误${drop_info}"
    elif [ "$terr" -ge "$NET_ERR_FAIL" ]; then
      mark 2 "net $ifn" "物理错误 $terr (rx_err=$rxerr tx_err=$txerr fifo=$fifo frame=$frm colls=$colls carrier=$carr)"
    else
      mark 1 "net $ifn" "物理错误 $terr (rx_err=$rxerr tx_err=$txerr fifo=$fifo frame=$frm colls=$colls carrier=$carr)"
    fi
  done < <(printf '%s\n' "$out" | grep '^NET_IFACE=')

  # mosdns
  local muci men mrun mudp
  muci="$(get MOSDNS_UCI)"; men="$(get MOSDNS_ENABLED)"; mrun="$(get MOSDNS_RUN)"; mudp="$(get MOSDNS_UDP)"
  if [ "$muci" = "0" ]; then
    printf '%b\n' "  ${C_DIM}mosdns: 配置中已禁用, 跳过${C_RST}"
  elif [ -n "$men" ]; then
    if   [ "$mrun" = "1" ] && [ "${mudp:-0}" -gt 0 ]; then mark 0 "mosdns" "运行中 (udp 监听 ${mudp} 个)"
    elif [ "$mrun" = "1" ]; then mark 1 "mosdns" "进程在但无 UDP 监听"
    elif [ "$men" = "1" ]; then mark 2 "mosdns" "服务已启用但未运行"
    else mark 1 "mosdns" "未运行(服务未启用)"; fi
    # 配置实读(信息级, 取不到不告警)
    local msrc mups mlisten
    msrc="$(get MOSDNS_UPSTREAM_SRC)"
    mups="$(printf '%s\n' "$out" | awk '/^MOSDNS_UPSTREAM=/{sub("^MOSDNS_UPSTREAM=","",$0); printf "%s%s", (c++?", ":""), $0}')"
    [ -n "$mups" ] && mark 0 "mosdns 上游" "$mups"
    mlisten="$(printf '%s\n' "$out" | awk '/^MOSDNS_LISTEN=/{sub("^MOSDNS_LISTEN=","",$0); printf "%s%s", (c++?", ":""), $0}')"
    [ -n "$mlisten" ] && mark 0 "mosdns 监听" "$mlisten"
  fi

  # DHCP DNS 下发(信息级, 取不到不告警)
  local dhcp_dns dnsmasq_53
  dhcp_dns="$(get DHCP_DNS)"; dnsmasq_53="$(get DNSMASQ_53)"
  if [ -n "$dhcp_dns" ]; then
    mark 0 "DHCP 下发" "option 6: $dhcp_dns"
  elif [ "$dnsmasq_53" = "1" ]; then
    mark 0 "DHCP 下发" "未设置 option 6, 默认下发本机 (dnsmasq :53 在听)"
  elif [ "$dnsmasq_53" = "0" ]; then
    mark 0 "DHCP 下发" "未设置 option 6, dnsmasq 未监听 :53"
  fi

  # openclash
  local ocuci ocen ocrun ocapi ocproxy ocver
  ocuci="$(get OPENCLASH_UCI)"; ocen="$(get OPENCLASH_ENABLED)"; ocrun="$(get OPENCLASH_RUN)"
  ocapi="$(get OPENCLASH_API)"; ocproxy="$(get OPENCLASH_PROXY)"
  if [ "$ocuci" = "0" ]; then
    printf '%b\n' "  ${C_DIM}openclash: 配置中已禁用, 跳过${C_RST}"
  elif [ -n "$ocen" ]; then
    ocver="$(printf '%s' "$ocapi" | sed -n 's/.*"version"[": ]*"\{0,1\}\([^"]*\)"\{0,1\}.*/\1/p')"
    if   [ "$ocrun" != "1" ] && [ "$ocen" = "1" ]; then mark 2 "openclash" "服务已启用但内核未运行"
    elif [ "$ocrun" != "1" ]; then mark 1 "openclash" "未运行(服务未启用)"
    elif [ -z "$ocver" ]; then mark 1 "openclash" "内核运行中但 API 无响应"
    else mark 0 "openclash" "运行中, 内核 $ocver"; fi
    if [ "$ocrun" = "1" ] && [ -n "$ocproxy" ]; then
      [ "$ocproxy" = "204" ] && mark 0 "代理出口" "generate_204 通过" \
        || mark 1 "代理出口" "返回 $ocproxy (期望 204)"
    fi
  fi

  # conntrack
  if [ -n "$ct" ] && [ -n "$ctmax" ] && [ "$ctmax" -gt 0 ]; then
    local cpct=$((ct * 100 / ctmax))
    if   [ "$cpct" -ge "$CONNTRACK_FAIL_PCT" ]; then mark 2 "conntrack" "$ct/$ctmax (${cpct}%)"
    elif [ "$cpct" -ge "$CONNTRACK_WARN_PCT" ]; then mark 1 "conntrack" "$ct/$ctmax (${cpct}%)"
    else mark 0 "conntrack" "$ct/$ctmax (${cpct}%)"; fi
  fi

  # temperature
  if [ -n "$temp_mc" ]; then
    local tc=$((temp_mc / 1000))
    if   [ "$tc" -ge "$TEMP_FAIL_C" ]; then mark 2 "temp" "${tc}°C"
    elif [ "$tc" -ge "$TEMP_WARN_C" ]; then mark 1 "temp" "${tc}°C"
    else mark 0 "temp" "${tc}°C"; fi
  fi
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

  echo "OpenWrt 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  local h
  for h in "${hosts[@]}"; do check_host "$h"; nestwatch_target_end "$h"; done

  echo
  case "$WORST" in
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
