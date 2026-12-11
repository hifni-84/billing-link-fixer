#!/usr/bin/env bash
# install-windows-vm.sh — Pasang mesin virtual Windows di server yang sudah ada billingnya.
#
#   sudo bash deploy/install-windows-vm.sh --cek
#   sudo bash deploy/install-windows-vm.sh --pasang --iso /home/najwa/Win10.iso
#   sudo bash deploy/install-windows-vm.sh --list
#   sudo bash deploy/install-windows-vm.sh --start windows
#   sudo bash deploy/install-windows-vm.sh --hapus windows
#
# Opsi:
#   --nama <n>       nama mesin virtual (default: windows)
#   --iso <path|url> file ISO Windows, atau URL untuk diunduh
#   --ram <MB>       RAM mesin virtual (default: 4096)
#   --cpu <n>        jumlah core (default: 4)
#   --disk <GB>      ukuran hard disk (default: 60)
#   --vnc <port>     port VNC di 127.0.0.1 (default: 5910)
#   --bridge <iface> pakai bridge jaringan tertentu supaya VM terlihat dari LAN
#   --virtio         disk pakai driver virtio (lebih cepat, butuh ISO driver virtio-win)
#   --virtio-iso <p> ISO driver virtio-win (dipakai bersama --virtio)
#
# Skrip ini hanya menambah mesin virtual. Billing, database, dan layanan lain
# tidak disentuh. Semua perubahan bisa dibatalkan dengan --hapus.
set -euo pipefail

IMG_DIR="/var/lib/libvirt/images"
BILLING_SERVICE="mikrotik-billing"

die() { echo "BERHENTI: $*" >&2; exit 1; }

need_root() { [[ $EUID -eq 0 ]] || die "Jalankan dengan sudo."; }

have() { command -v "$1" >/dev/null 2>&1; }

mem_available_mb() { awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo; }

disk_free_gb() {
  local d="$1"
  mkdir -p "$d" 2>/dev/null || true
  df -BG --output=avail "$d" 2>/dev/null | tail -1 | tr -dc '0-9'
}

vcpu_total() { nproc 2>/dev/null || echo 1; }

cpu_has_virt() { grep -c -E '(vmx|svm)' /proc/cpuinfo 2>/dev/null || true; }

# ---------------------------------------------------------------- cek (baca saja)
do_cek() {
  echo "=== Kesiapan mesin virtual Windows ==="
  local ok=1

  if [[ -e /dev/kvm ]]; then
    echo "  [OK]   KVM aktif (/dev/kvm ada)"
  else
    echo "  [X]    KVM tidak ada. VPS ini mungkin tidak mengizinkan nested virtualization."
    ok=0
  fi

  local v; v="$(cpu_has_virt)"
  if [[ "${v:-0}" -gt 0 ]]; then
    echo "  [OK]   CPU mendukung virtualisasi ($v core)"
  else
    echo "  [X]    CPU tidak melaporkan dukungan virtualisasi (vmx/svm)"
    ok=0
  fi

  if have virsh && systemctl is-active --quiet libvirtd 2>/dev/null; then
    echo "  [OK]   libvirt berjalan"
  elif have virsh; then
    echo "  [!]    libvirt terpasang tapi belum berjalan"
  else
    echo "  [!]    libvirt belum terpasang (akan dipasang otomatis saat --pasang)"
  fi

  local ram; ram="$(mem_available_mb)"
  echo "  [i]    RAM bebas saat ini: ${ram} MB"
  if [[ "${ram:-0}" -ge 6144 ]]; then
    echo "  [OK]   RAM cukup untuk Windows 4 GB + cadangan untuk billing"
  else
    echo "  [!]    RAM bebas tipis. Tutup dulu beban lain atau kurangi --ram"
  fi

  local dg; dg="$(disk_free_gb "$IMG_DIR")"
  echo "  [i]    Disk bebas di $IMG_DIR: ${dg} GB"
  if [[ "${dg:-0}" -ge 70 ]]; then
    echo "  [OK]   Disk cukup untuk Windows (60 GB)"
  else
    echo "  [!]    Disk tipis. Windows butuh sekitar 60 GB"
  fi

  local c; c="$(vcpu_total)"
  echo "  [i]    Total core CPU: $c"

  if systemctl is-active --quiet "$BILLING_SERVICE" 2>/dev/null; then
    echo "  [OK]   Billing ($BILLING_SERVICE) sedang jalan"
  else
    echo "  [!]    Billing ($BILLING_SERVICE) tidak terdeteksi sedang jalan"
  fi

  if virsh list --all >/dev/null 2>&1; then
    echo "  [i]    Mesin virtual yang ada:"
    virsh list --all | sed 's/^/         /'
  fi

  echo
  if [[ $ok -eq 1 ]]; then
    echo "HASIL: server ini siap memasang Windows."
    echo "Lanjutkan: sudo bash $0 --pasang --iso /path/ke/Windows.iso"
  else
    echo "HASIL: ada syarat yang belum terpenuhi (lihat tanda [X] di atas)."
  fi
}

# ---------------------------------------------------------------- paket
ensure_packages() {
  local pkgs=()
  have qemu-img || pkgs+=("qemu-kvm")
  have virsh   || pkgs+=("libvirt-daemon-system" "libvirt-clients")
  have virt-install || pkgs+=("virt-install")
  [[ -f /usr/share/OVMF/OVMF_CODE_4M.fd ]] || pkgs+=("ovmf")
  if [[ ${#pkgs[@]} -gt 0 ]]; then
    echo "INFO: memasang paket: ${pkgs[*]}"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}"
    systemctl enable --now libvirtd || true
  fi
}

# ---------------------------------------------------------------- pasang
do_pasang() {
  need_root
  [[ -n "$ISO" ]] || die "Tentukan ISO Windows dengan --iso /path/Windows.iso (atau URL)."
  ensure_packages

  # unduh ISO kalau berupa URL
  if [[ "$ISO" == http://* || "$ISO" == https://* ]]; then
    local f; f="$(basename "${ISO%%\?*}")"
    [[ -n "$f" ]] || f="windows.iso"
    mkdir -p /var/lib/libvirt/iso
    if [[ -s "/var/lib/libvirt/iso/$f" ]]; then
      echo "INFO: ISO sudah ada, dipakai ulang: /var/lib/libvirt/iso/$f"
    else
      echo "INFO: mengunduh ISO ke /var/lib/libvirt/iso/$f"
      curl -fL --retry 3 -o "/var/lib/libvirt/iso/$f" "$ISO"
    fi
    ISO="/var/lib/libvirt/iso/$f"
  fi
  [[ -f "$ISO" ]] || die "ISO tidak ditemukan: $ISO"

  local ram_min=$((RAM + 2048))
  local ram_now; ram_now="$(mem_available_mb)"
  if [[ "${ram_now:-0}" -lt $ram_min ]]; then
    die "RAM bebas ${ram_now} MB, butuh ${ram_min} MB (${RAM} MB untuk VM + 2048 MB cadangan billing). Kurangi --ram atau bebaskan RAM dulu."
  fi

  local dg; dg="$(disk_free_gb "$IMG_DIR")"
  [[ "${dg:-0}" -ge $((DISK_GB + 10)) ]] || die "Disk bebas ${dg} GB, butuh $((DISK_GB + 10)) GB. Kurangi --disk."

  if virsh dominfo "$NAME" >/dev/null 2>&1; then
    die "Mesin virtual '$NAME' sudah ada. Pakai --nama lain, atau --hapus $NAME dulu."
  fi

  mkdir -p "$IMG_DIR"
  local disk="$IMG_DIR/$NAME.qcow2"
  [[ -e "$disk" ]] && die "Berkas disk sudah ada: $disk. Pindahkan dulu kalau memang mau mengulang."
  echo "INFO: membuat hard disk $disk ($DISK_GB GB)"
  qemu-img create -f qcow2 "$disk" "${DISK_GB}G" >/dev/null

  local bus="sata"
  local extra=()
  if [[ $VIRTIO -eq 1 ]]; then
    bus="virtio"
    [[ -n "${VIRTIO_ISO:-}" && -f "$VIRTIO_ISO" ]] || \
      die "--virtio butuh ISO driver virtio-win: --virtio-iso /path/virtio-win.iso"
    extra+=(--cdrom "$VIRTIO_ISO")
  fi

  local netargs=(--network network=default,model=virtio)
  if [[ -n "$BRIDGE" ]]; then
    [[ -e "/sys/class/net/$BRIDGE" ]] || die "Bridge $BRIDGE tidak ada. Cek: ip -br link"
    netargs=(--network "bridge=$BRIDGE,model=virtio")
  fi

  local vnc="$VNC_PORT"
  while ss -ltn "sport = :$vnc" 2>/dev/null | grep -q ":$vnc"; do vnc=$((vnc + 1)); done

  echo "INFO: memulai pemasangan Windows"
  echo "      nama=$NAME  ram=${RAM}MB  cpu=$CPU  disk=${DISK_GB}GB  vnc=127.0.0.1:$vnc"

  local common=(
    --name "$NAME"
    --memory "$RAM"
    --vcpus "$CPU"
    --disk "path=$disk,size=$DISK_GB,format=qcow2,bus=$bus"
    --graphics "vnc,listen=127.0.0.1,port=$vnc"
    --video qxl
    --boot uefi
    --noautoconsole
  )

  if ! virt-install "${common[@]}" --cdrom "$ISO" "${netargs[@]}" \
        --os-variant win10 "${extra[@]}" 2>/tmp/win-vm.log; then
    echo "WARN: --os-variant win10 ditolak, dicoba ulang tanpa os-variant."
    tail -5 /tmp/win-vm.log || true
    virt-install "${common[@]}" --cdrom "$ISO" "${netargs[@]}" "${extra[@]}"
  fi

  echo
  echo "=== Selesai. Langkah berikutnya ==="
  echo "1. Buka layar pemasangan Windows dari komputer Anda (lewat PuTTY):"
  echo "     ssh -L $vnc:127.0.0.1:$vnc najwa@192.168.23.5"
  echo "   Lalu di VNC Viewer / TigerVNC, sambungkan ke:  localhost:$vnc"
  echo "2. Ikuti pemasangan Windows seperti biasa. Hard disk sudah disiapkan."
  echo "3. Setelah Windows jalan, nyalakan Remote Desktop di dalam Windows"
  echo "   (Settings -> System -> Remote Desktop -> On) supaya bisa diakses lewat RDP."
  echo
  echo "Perintah lain:"
  echo "  sudo bash $0 --list                 daftar mesin virtual"
  echo "  sudo bash $0 --start $NAME          nyalakan"
  echo "  sudo bash $0 --stop $NAME           matikan rapi"
  echo "  sudo bash $0 --hapus $NAME          hapus mesin virtual + disknya"
}

# ---------------------------------------------------------------- lain-lain
do_list() {
  have virsh || die "libvirt belum terpasang."
  virsh list --all
  echo
  echo "Disk di $IMG_DIR:"
  ls -1sh "$IMG_DIR"/*.qcow2 2>/dev/null | sed 's/^/  /' || echo "  (belum ada)"
}

do_start() {
  need_root
  [[ -n "$TARGET" ]] || die "Penggunaan: --start <nama>"
  virsh start "$TARGET"
  echo "OK: $TARGET nyala."
}

do_stop() {
  need_root
  [[ -n "$TARGET" ]] || die "Penggunaan: --stop <nama>"
  virsh shutdown "$TARGET"
  echo "OK: $TARGET dimatikan rapi."
}

do_hapus() {
  need_root
  [[ -n "$TARGET" ]] || die "Penggunaan: --hapus <nama>"
  echo "INFO: menghapus mesin virtual '$TARGET' beserta disknya. Tidak bisa dibatalkan."
  virsh destroy "$TARGET" 2>/dev/null || true
  virsh undefine "$TARGET" --nvram 2>/dev/null || virsh undefine "$TARGET" 2>/dev/null || true
  rm -f "$IMG_DIR/$TARGET.qcow2"
  echo "OK: $TARGET dihapus."
}

# ---------------------------------------------------------------- argumen
ACTION=""
NAME="windows"
TARGET=""
ISO=""
RAM=4096
CPU=4
DISK_GB=60
VNC_PORT=5910
BRIDGE=""
VIRTIO=0
VIRTIO_ISO=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cek)    ACTION="cek" ;;
    --pasang) ACTION="pasang" ;;
    --list)   ACTION="list" ;;
    --start)  ACTION="start"; TARGET="${2:-}"; shift ;;
    --stop)   ACTION="stop";  TARGET="${2:-}"; shift ;;
    --hapus)  ACTION="hapus"; TARGET="${2:-}"; shift ;;
    --nama)   NAME="$(echo "${2:-}" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-')"; shift ;;
    --iso)    ISO="${2:-}"; shift ;;
    --ram)    RAM="${2:-4096}"; shift ;;
    --cpu)    CPU="${2:-4}"; shift ;;
    --disk)   DISK_GB="${2:-60}"; shift ;;
    --vnc)    VNC_PORT="${2:-5910}"; shift ;;
    --bridge) BRIDGE="${2:-}"; shift ;;
    --virtio) VIRTIO=1 ;;
    --virtio-iso) VIRTIO_ISO="${2:-}"; shift ;;
    -h|--help) ACTION="cek" ;;
    *) die "Opsi tidak dikenal: $1" ;;
  esac
  shift
done

[[ -n "$NAME" ]] || die "Nama mesin virtual tidak valid."
[[ "$RAM" =~ ^[0-9]+$ && "$RAM" -ge 1024 ]] || die "--ram harus angka MB, minimal 1024."
[[ "$CPU" =~ ^[0-9]+$ && "$CPU" -ge 1 ]] || die "--cpu harus angka, minimal 1."
[[ "$DISK_GB" =~ ^[0-9]+$ && "$DISK_GB" -ge 20 ]] || die "--disk harus angka GB, minimal 20."

case "$ACTION" in
  cek)    do_cek ;;
  pasang) do_pasang ;;
  list)   do_list ;;
  start)  do_start ;;
  stop)   do_stop ;;
  hapus)  do_hapus ;;
  *)      do_cek ;;
esac
