#!/bin/sh
set -e
CFG=/config
if [ ! -f "$CFG/pairing.json" ]; then
  : "${OBSINK_SERVER:?set OBSINK_SERVER}"
  : "${OBSINK_PAIRING_CODE:?set OBSINK_PAIRING_CODE}"
  obsink --config-dir "$CFG" pair --server "$OBSINK_SERVER" --code "$OBSINK_PAIRING_CODE" --name "${OBSINK_DEVICE_NAME:-docker}"
fi
if [ ! -f "$CFG/master.key" ]; then
  : "${OBSINK_PASSPHRASE:?set OBSINK_PASSPHRASE}"
  obsink --config-dir "$CFG" unlock
fi
exec obsink --config-dir "$CFG" sync /vault --yes "$@"
