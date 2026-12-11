# Mesin virtual Windows di server billing

Server yang menjalankan billing bisa sekaligus menjalankan Windows di dalamnya
(lewat KVM, sama seperti MikroTik CHR yang dulu pernah dipasang). Billing tetap
jalan sendiri; Windows hidup di mesin virtual terpisah.

## 1. Cek kesiapan (baca saja, tidak mengubah apa pun)

```bash
sudo bash /opt/mikrotik-billing/deploy/install-windows-vm.sh --cek
```

Yang diperiksa: KVM aktif, CPU mendukung virtualisasi, RAM bebas, disk bebas,
status billing.

## 2. Siapkan file ISO Windows

Unduh resmi dari Microsoft:
https://www.microsoft.com/software-download/windows10

Taruh di server, misalnya:

```bash
mkdir -p ~/iso
# salin Win10.iso ke ~/iso dengan WinSCP/FileZilla, lalu:
ls -lh ~/iso
```

## 3. Pasang Windows

```bash
sudo bash /opt/mikrotik-billing/deploy/install-windows-vm.sh \
  --pasang --iso /home/najwa/iso/Win10.iso
```

Bawaan: nama `windows`, RAM 4 GB, 4 core, disk 60 GB.
Ganti dengan `--nama`, `--ram`, `--cpu`, `--disk`.

## 4. Buka layar pemasangan Windows

Dari komputer Anda (PuTTY), buat terusan port:

```bash
ssh -L 5910:127.0.0.1:5910 najwa@192.168.23.5
```

Lalu buka VNC Viewer / TigerVNC dan sambungkan ke `localhost:5910`.
Ikuti pemasangan Windows seperti biasa (hard disk sudah dibuatkan).

## 5. Setelah Windows jalan

- Nyalakan Remote Desktop di Windows: Settings → System → Remote Desktop → On.
- Akses lewat RDP dari komputer Anda.

## Perintah lain

```bash
sudo bash deploy/install-windows-vm.sh --list          # daftar mesin virtual
sudo bash deploy/install-windows-vm.sh --start windows # nyalakan
sudo bash deploy/install-windows-vm.sh --stop windows  # matikan rapi
sudo bash deploy/install-windows-vm.sh --hapus windows # hapus + disknya
```

## Catatan penting

- **RAM**: sisakan minimal 2 GB untuk billing. Server 32 GB aman untuk
  Windows 4–8 GB.
- **Windows 11**: butuh TPM. Kalau mau Windows 11, bilang saja supaya
  TPM ditambahkan ke konfigurasi mesin virtual.
- **Jaringan**: bawaan pakai jaringan terbatas (VM punya internet, bisa diakses
  dari server). Kalau ingin VM punya IP sendiri di LAN (misal 192.168.23.x),
  perlu bridge — itu mengubah konfigurasi jaringan server, jadi dilakukan
  terpisah setelah dicek dulu.
- **Lisensi**: Windows butuh lisensi sendiri; itu di luar urusan server.
- Billing, database, dan Mikhmon tidak disentuh skrip ini.
