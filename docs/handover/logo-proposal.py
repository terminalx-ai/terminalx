"""Measures the mark in resources/icon-source/logo.svg and draws a proposal: the same three strokes, set on common edges."""
import sys, cairosvg
from shapely.geometry import LineString
from shapely.ops import unary_union
from PIL import Image, ImageDraw, ImageFont
import io
OUT = sys.argv[1]
def stroke(points, width, soft=0):
    s = LineString(points).buffer(width/2, cap_style='square', join_style='mitre', mitre_limit=10)
    return s if not soft else s.buffer(-soft).buffer(soft, quad_segs=8)
def path(g):
    polys = g.geoms if hasattr(g,'geoms') else [g]
    return ' '.join('M'+' L'.join(f'{x:.2f} {y:.2f}' for x,y in r.coords[:-1])+' Z' for p in polys for r in [p.exterior,*p.interiors])
def mark(kind):
    if kind=='now':
        a=stroke([(25,30),(45,50),(25,70)],8); u=stroke([(55,70),(80,70)],8); x=unary_union([stroke([(60,30),(80,50)],6),stroke([(80,30),(60,50)],6)]); return a,u,x
    r=0.9
    # Chevron, underscore and cross share a top edge (y 26) and a foot (y 74); underscore and cross share both sides.
    h=8/2*2**.5; a=stroke([(26-0+0,26+h),(26+24-h,50),(26,74-h)],8,r)
    w=6.8; e=w/2*2**.5; L,R=56,84
    x=unary_union([LineString([(L+e,26+e),(R-e,26+e+(R-L-2*e))]).buffer(w/2,cap_style='square',join_style='mitre'),LineString([(R-e,26+e),(L+e,26+e+(R-L-2*e))]).buffer(w/2,cap_style='square',join_style='mitre')]).buffer(-r).buffer(r,quad_segs=8)
    u=LineString([(L+4,70),(R-4,70)]).buffer(4,cap_style='square').buffer(-r).buffer(r,quad_segs=8)
    return a,u,x
def svg(kind, ink='#fff', bg=None, second=.8):
    a,u,x=mark(kind); b=unary_union([a,u,x]).bounds; cx,cy=(b[0]+b[2])/2,(b[1]+b[3])/2; S=100
    body=f'<path d="{path(a)}"/><path d="{path(u)}"/><path d="{path(x)}" fill-rule="evenodd" opacity="{second}"/>'
    tile=f'<rect x="{cx-S/2}" y="{cy-S/2}" width="{S}" height="{S}" rx="22" fill="{bg}"/>' if bg else ''
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{cx-S/2} {cy-S/2} {S} {S}">{tile}<g fill="{ink}">{body}</g></svg>'
for k in ('now','proposal'):
    print(k, {n:[round(v,2) for v in g.bounds] for n,g in zip(('chevron','underscore','cross'),mark(k))})
a,u,x=mark('proposal')
open(f'{OUT}/logo-proposal.svg','w').write(f'<svg xmlns="http://www.w3.org/2000/svg" width="68" height="54" viewBox="18 23 68 54" fill="#FFFFFF">\n  <path d="{path(a)}"/>\n  <path d="{path(u)}"/>\n  <path d="{path(x)}" fill-rule="evenodd" opacity="0.8"/>\n</svg>\n')
F=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',18)
def png(s,n): return Image.open(io.BytesIO(cairosvg.svg2png(bytestring=s.encode(),output_width=n,output_height=n))).convert('RGBA')
W,H=1640,860; o=Image.new('RGB',(W,H),'white'); d=ImageDraw.Draw(o); d.rectangle((W//2,0,W,H),fill='black')
for row,k in enumerate(('now','proposal')):
    y=40+row*430
    d.text((24,y-28),'Now' if k=='now' else 'Proposal: same mark, common edges',font=F,fill='black')
    for side,(ink,x0) in enumerate((('#000',24),('#fff',W//2+24))):
        i=png(svg(k,ink),300); o.paste(i,(x0,y),i)
        i=png(svg(k,'#fff','#0b0b0b' if side else '#000'),150); o.paste(i,(x0+310,y+10),i)
        xx=x0+310
        for n in (64,32,24,16):
            i=png(svg(k,ink),n); o.paste(i,(xx,y+200),i)
            j=i.resize((n*0+96,96),Image.NEAREST) if n in(16,24) else None
            if j: o.paste(j,(xx+ (170 if n==16 else 70),y+200+ (0)),j)
            xx+=n+16
o.save(f'{OUT}/logo-now-and-proposal.png')
