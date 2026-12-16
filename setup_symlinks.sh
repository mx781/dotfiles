#!/bin/bash

mkdir -p $HOME/.config/nvim
ln -s $(pwd)/.vimrc $HOME/.vimrc
ln -s $(pwd)/nvim/init.lua $HOME/.config/nvim/init.lua

ln -sf $(pwd)/.bash_aliases $HOME/.bash_aliases
ln -sf $(pwd)/.xsession $HOME/.xsession
ln -sf $(pwd)/scripts $HOME/scripts
mkdir -p $HOME/.local/bin
ln -sf $(pwd)/scripts/chromium-rdp $HOME/.local/bin/chromium-rdp
ln -sf $(pwd)/scripts/calc $HOME/.local/bin/calc
ln -s $(pwd)/.xmonad $HOME/.xmonad

mkdir -p $HOME/Pictures
ln -s $(pwd)/Pictures/bg-mandra.jpg $HOME/Pictures/bg-mandra.jpg
ln -s $(pwd)/Pictures/bg-rust.jpg $HOME/Pictures/bg-rust.jpg
ln -s $(pwd)/Pictures/bg-kristaps-ungurs.jpg $HOME/Pictures/bg-kristaps-ungurs.jpg
ln -s $(pwd)/Pictures/bg-karina-skrypnik.jpg $HOME/Pictures/bg-karina-skrypnik.jpg

sudo mkdir -p /usr/share/X11/xkb/symbols
sudo ln -s $(pwd)/usr/share/X11/xkb/symbols/lv_pok3r_p1 /usr/share/X11/xkb/symbols/lv_pok3r_p1

sudo ln -sf $(pwd)/etc/udev/rules.d/90-backlight.rules /etc/udev/rules.d/90-backlight.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=backlight

# pi coding agent: extensions (whole dir), keybindings, voice-mode sources.
# Machine-local / secret files (settings.json, models.json, auth.json) stay out of the repo.
mkdir -p $HOME/.pi/agent/voice
if [ -d $HOME/.pi/agent/extensions ] && [ ! -L $HOME/.pi/agent/extensions ]; then
	echo "~/.pi/agent/extensions is a real dir; move its contents into .pi/agent/extensions/ first" >&2
else
	ln -sfn $(pwd)/.pi/agent/extensions $HOME/.pi/agent/extensions
fi
ln -sf $(pwd)/.pi/agent/keybindings.json $HOME/.pi/agent/keybindings.json
for f in stt-server.py stt-server.sh x11-keywatch.c setup.sh; do
	ln -sf $(pwd)/.pi/agent/voice/$f $HOME/.pi/agent/voice/$f
done
# then once: ~/.pi/agent/voice/setup.sh   (venv + faster-whisper + x11-keywatch)
