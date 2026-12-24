# USB HDD の温度と S.M.A.R.T. を読んで、モニターが見るファイルに書き出す (読むだけで、HDD の中身は変えない).
# DSM の「タスクスケジューラ」に、ユーザー root・5 分ごとで登録する. 詳しくは docs/USB_HDD.md
# 休止中の HDD は起こさない (-n standby). 製造番号は書き出さない
D=/volume1/docker/nas-temp/data
for b in /sys/block/sd*; do
  case "$(readlink -f "$b")" in */usb*) ;; *) continue ;; esac
  n=${b##*/}
  echo "@@ $n"
  smartctl -d sat -n standby -i -H -A "/dev/$n" | grep -v -i serial
done > "$D/usb-disks.tmp" 2>&1
chmod 644 "$D/usb-disks.tmp"
mv -f "$D/usb-disks.tmp" "$D/usb-disks.txt"
