"""The store pictures, from one drawing: the ridge on the watch's start screen, with a trail
going up it. The launcher icon is separate, resources/images/menu_icon.png,
and so is the store banner, a capture of the map page.
Run: python store/make_icons.py"""
import os
from PIL import Image, ImageDraw, ImageFont
HERE = os.path.dirname(os.path.abspath(__file__))
SKY, SUN, FAR, MID, NEAR = (170, 255, 255), (255, 170, 0), (85, 170, 85), (0, 170, 0), (0, 85, 0)
SNOW, DOT = (255, 255, 255), (255, 85, 0)

# in units of the tile: x and y from 0 to 1
RIDGE = [(-.7, 1.1), (-.1, .72), (.10, .52), (.22, .62), (.52, .20), (.70, .46), (.80, .38), (1.1, .74), (1.1, 1.1), (-.1, 1.1)]
CAP   = [(.52, .20), (.622, .347), (.56, .37), (.51, .32), (.46, .375), (.408, .357)]
HILL  = [(-.8, 1.1), (-.1, .80), (.20, .64), (.48, .80), (.78, .62), (1.1, .80), (1.1, 1.1), (-.1, 1.1)]
FRONT = [(-.6, 1.1), (-.1, .96), (.32, .80), (.66, .93), (1.1, .78), (1.1, 1.1), (-.1, 1.1)]
TRAIL = [(.17, 1.02), (.33, .85), (.27, .73), (.47, .62), (.40, .51), (.52, .40)]

def scene(d, ox, oy, k, trail=True, near=True):
    p = lambda pts: [(ox + x * k, oy + y * k) for x, y in pts]
    disc = lambda x, y, r, c: d.ellipse([ox + (x - r) * k, oy + (y - r) * k, ox + (x + r) * k, oy + (y + r) * k], fill=c)
    disc(.22, .30, .11, SUN)
    d.polygon(p(RIDGE), fill=FAR); d.polygon(p(CAP), fill=SNOW); d.polygon(p(HILL), fill=MID)
    if near: d.polygon(p(FRONT), fill=NEAR)
    if trail:
        w = .034
        for (x0, y0), (x1, y1) in zip(TRAIL, TRAIL[1:]):
            for i in range(61): disc(x0 + (x1 - x0) * i / 60, y0 + (y1 - y0) * i / 60, w / 2, SNOW)
        disc(.52, .40, .062, SNOW); disc(.52, .40, .042, DOT)

def tile(size, ss=8):
    im = Image.new('RGB', (size * ss, size * ss), SKY)
    scene(ImageDraw.Draw(im), 0, 0, size * ss)
    return im.resize((size, size), Image.LANCZOS)

def banner(w=720, h=320, ss=3):
    im = Image.new('RGB', (w * ss, h * ss), SKY)
    d = ImageDraw.Draw(im)
    d.polygon([(0, h * ss * .80), (w * ss * .25, h * ss * .62), (w * ss * .52, h * ss * .80), (w * ss, h * ss), (0, h * ss)], fill=FAR)
    scene(d, (w - 1.12 * h) * ss, -.06 * h * ss, 1.12 * h * ss)
    d.polygon([(0, h * ss * .90), (w * ss * .30, h * ss * .80), (w * ss * .64, h * ss * .965), (w * ss * .66, h * ss * 1.1), (0, h * ss * 1.1)], fill=NEAR)
    f = lambda n, s: ImageFont.truetype(os.path.join(os.environ['WINDIR'], 'Fonts', n), s * ss)
    d.text((36 * ss, 52 * ss), 'Hike Pebble 3', font=f('segoeuib.ttf', 50), fill=(0, 0, 0))
    d.text((38 * ss, 122 * ss), 'Climb, distance and time\non your wrist', font=f('segoeui.ttf', 25), fill=(0, 85, 85), spacing=5 * ss)
    return im.resize((w, h), Image.LANCZOS)

if __name__ == '__main__':
    put = lambda im, *p: im.save(os.path.join(HERE, *p), optimize=True)
    for n, name in ((48, 'icon_small_48'), (80, 'icon_80'), (144, 'icon_large_144'), (512, 'icon_master_512')): put(tile(n), name + '.png')
    put(banner(), 'title_720x320.png')
