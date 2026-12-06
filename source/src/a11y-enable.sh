# JDrive accessibility enable (runs on the car, plain sh). Appends, never overwrites.
SHORT=com.azran.jdrive/.gesture.GestureAccessibilityService
FULL=com.azran.jdrive/com.azran.jdrive.gesture.GestureAccessibilityService
CUR=$(settings get secure enabled_accessibility_services 2>/dev/null)
echo "before=$CUR"
OTHERS=""
OLDIFS=$IFS
IFS=:
for e in $CUR; do
  case "$e" in
    ""|null|com.azran.jdrive/*) ;;
    *) OTHERS="${OTHERS:+$OTHERS:}$e" ;;
  esac
done
IFS=$OLDIFS
echo "others=$OTHERS"
chk() {
  B=$(dumpsys accessibility 2>/dev/null | grep -ci 'label=JDrive')
  S=$(dumpsys activity services com.azran.jdrive 2>/dev/null | grep -c 'ServiceRecord.*GestureAccessibilityService')
  B=$((B + S))
  E=$(settings get secure enabled_accessibility_services 2>/dev/null | grep -c 'com.azran.jdrive')
  M=$(settings get secure accessibility_enabled 2>/dev/null)
  echo "$1: enabled=$E bound=$B master=$M"
  [ "$B" -ge 1 ] 2>/dev/null
}
if chk "initial"; then
  echo "already-bound"
else
  settings put secure enabled_accessibility_services "${OTHERS:+$OTHERS:}$SHORT"
  settings put secure accessibility_enabled 1
  sleep 1
  if ! chk "try1-relative"; then
    settings put secure enabled_accessibility_services "${OTHERS:+$OTHERS:}$FULL"
    settings put secure accessibility_enabled 0
    sleep 1
    settings put secure accessibility_enabled 1
    sleep 1
    if ! chk "try2-full-toggled"; then
      settings put secure enabled_accessibility_services "$OTHERS"
      sleep 1
      settings put secure enabled_accessibility_services "${OTHERS:+$OTHERS:}$SHORT"
      settings put secure accessibility_enabled 0
      sleep 1
      settings put secure accessibility_enabled 1
      sleep 2
      chk "try3-readd" || true
    fi
  fi
fi
echo "after=$(settings get secure enabled_accessibility_services 2>/dev/null)"
echo "master=$(settings get secure accessibility_enabled 2>/dev/null)"
chk "FINAL" || true
echo "dumpsys-azran:"
dumpsys accessibility 2>/dev/null | grep -i azran | head -3
