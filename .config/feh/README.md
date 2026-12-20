Press **Ctrl+C** (or **1**) in feh to copy the current image to the X11
clipboard as PNG. The image stays open. This copies the source image with
EXIF orientation applied, without feh's zoom or temporary rotations.

Press **>** (or **2**) to rotate the image file 90° clockwise and save it,
**<** (or **3**) for counterclockwise. The file is overwritten in place:
TIFF and PNG go through ImageMagick, keeping bit depth, compression and every
page; JPEG goes through `jpegtran`, so it is not re-encoded. **}** and **{**
rotate only the view, as feh's `>` and `<` do by default.

Requires `xclip`, `python3-pil`, `imagemagick` and `libjpeg-turbo-progs`.
Provisioning links this directory to `~/.config/feh` and the helpers through
`~/scripts`.
