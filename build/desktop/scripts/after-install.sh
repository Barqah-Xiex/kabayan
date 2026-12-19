#!/bin/bash
# KABAYAN deb postinst - /usr/bin symlink + SUID chrome-sandbox
# (userns dicek runtime oleh Chrome; di Ubuntu dengan AppArmor userns
#  tetap diblokir untuk binary unconfined, jadi SUID helper wajib 4755)

EXE=/opt/KABAYAN/kabayan

if type update-alternatives 2>/dev/null >&1; then
    if [ -L '/usr/bin/kabayan' -a -e '/usr/bin/kabayan' -a "$(readlink '/usr/bin/kabayan')" != '/etc/alternatives/kabayan' ]; then
        rm -f '/usr/bin/kabayan'
    fi
    update-alternatives --install '/usr/bin/kabayan' 'kabayan' "$EXE" 100 || ln -sf "$EXE" '/usr/bin/kabayan'
else
    ln -sf "$EXE" '/usr/bin/kabayan'
fi

chown root:root '/opt/KABAYAN/chrome-sandbox' 2>/dev/null || true
chmod 4755 '/opt/KABAYAN/chrome-sandbox' || true

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi
if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
# Refresh the icon theme cache so the KABAYAN icon shows immediately instead
# of a generic gear until the next login.
if hash gtk-update-icon-cache 2>/dev/null; then
    gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true
fi
