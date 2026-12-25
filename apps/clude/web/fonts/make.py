import sys
from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
src='/home/user/clude/apps/web/public/fonts/'
out='/home/user/clude/apps/clude/web/fonts/'
latin='U+0020-007E,U+00A0-017F,U+0192,U+0218-021B,U+02C6,U+02DA,U+02DC,U+1E9E,U+2010-2015,U+2018-201E,U+2020-2022,U+2026,U+2030,U+2032,U+2033,U+2039,U+203A,U+2044,U+20AC,U+2122,U+2190-2193,U+2212,U+2248,U+2260,U+2264,U+2265,U+00D7'
ascii_='U+0020-007E,U+00A0-00FF,U+2010-2015,U+2018-201E,U+2022,U+2026,U+2190-2193,U+2212,U+2500-2503,U+250C,U+2510,U+2514,U+2518,U+251C,U+2524,U+252C,U+2534,U+253C'
def make(name, dest, ranges, features, limits=None):
    font=TTFont(src+name)
    o=subset.Options(); o.flavor='woff2'; o.layout_features=features; o.name_IDs=[0,1,2,3,4,5,6,13,14]; o.hinting=False; o.notdef_outline=True
    s=subset.Subsetter(o); s.populate(unicodes=subset.parse_unicodes(ranges)); s.subset(font)
    if limits:
        import io; b=io.BytesIO(); font.flavor=None; font.save(b); b.seek(0); font=instancer.instantiateVariableFont(TTFont(b, lazy=False), limits)
    font.flavor='woff2'; font.save(out+dest)
make('FunnelSans-Variable.ttf','funnel-sans.woff2',latin,['ccmp','locl','liga','kern','mark','mkmk','tnum','pnum','case','frac'])
make('FunnelSans-Italic-Variable.ttf','funnel-sans-italic.woff2',latin,['ccmp','locl','liga','kern','mark','mkmk'])
make('Inconsolata-Variable.ttf','inconsolata.woff2',ascii_,['ccmp','locl','zero'],{'wdth':100,'wght':(400,700)})
