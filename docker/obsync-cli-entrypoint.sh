#!/bin/sh
set -e
CFG=/config
if [ ! -f "$CFG/pairing.json" ]; then
  : "${OBSYNC_SERVER:?set OBSYNC_SERVER}"
  : "${OBSYNC_PAIRING_CODE:?set OBSYNC_PAIRING_CODE}"
  obsync --config-dir "$CFG" pair --server "$OBSYNC_SERVER" --code "$OBSYNC_PAIRING_CODE" --name "${OBSYNC_DEVICE_NAME:-docker}"
fi
if [ ! -f "$CFG/master.key" ]; then
  : "${OBSYNC_PASSPHRASE:?set OBSYNC_PASSPHRASE}"
  obsync --config-dir "$CFG" unlock
fi
exec obsync --config-dir "$CFG" sync /vault --yes "$@"
