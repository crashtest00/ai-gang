"""Convert the <article> element of an HTML file (argv[1]) to markdown. Figures are dropped.
If the page has no <article>, pass a CSS class (argv[2]) naming the content container instead."""
import sys, re
from html.parser import HTMLParser

class P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.cls=sys.argv[2] if len(sys.argv)>2 else None
        self.ctag=None; self.cdepth=0
        self.out=[]; self.buf=[]; self.in_art=0; self.skip=0
        self.list=[]; self.href=[]; self.pre=False; self.bq=0
        self.meta={}
    def flush(self, prefix=""):
        t="".join(self.buf); self.buf=[]
        t=re.sub(r'[ \t\r\n]+',' ',t).strip() if not self.pre else t.strip("\n")
        if t: self.out.append(prefix+t)
    def handle_starttag(self,tag,a):
        a=dict(a)
        if self.cls:
            if self.ctag is None and self.cls in (a.get("class") or "").split():
                self.ctag=tag; self.cdepth=1; self.in_art=1; return
            if self.ctag==tag and self.in_art: self.cdepth+=1
        elif tag=="article": self.in_art+=1; return
        if not self.in_art: return
        if tag in("script","style","svg","figure","noscript","button","nav"): self.skip+=1; return
        if self.skip: return
        if tag in("h1","h2","h3","h4","p","ul","ol","blockquote","pre"): self.flush("> " if self.bq else "")
        if tag=="blockquote": self.bq+=1
        if tag in("ul","ol"): self.list.append([tag,0])
        if tag=="li": self.flush(); 
        if tag=="pre": self.pre=True; self.buf.append("")
        if tag=="a" and a.get("href"): self.href.append(a["href"]); self.buf.append("[")
        elif tag=="a": self.href.append(None)
        if tag in("strong","b"): self.buf.append("**")
        if tag in("em","i"): self.buf.append("*")
        if tag=="code" and not self.pre: self.buf.append("`")
        if tag=="br": self.buf.append("\n" if self.pre else " ")
        self.cur=tag; self.stack=getattr(self,"stack",[])+[tag]
    def handle_endtag(self,tag):
        if self.cls:
            if self.ctag==tag and self.in_art:
                self.cdepth-=1
                if self.cdepth==0: self.flush(); self.in_art=0; self.ctag=None; return
        elif tag=="article": self.in_art-=1; return
        if not self.in_art: return
        if tag in("script","style","svg","figure","noscript","button","nav"): self.skip-=1; return
        if self.skip: return
        if tag in("h1","h2","h3","h4"): self.flush("#"*int(tag[1])+" ")
        elif tag=="p": self.flush("> " if self.bq else "")
        elif tag=="li":
            l=self.list[-1] if self.list else ["ul",0]
            l[1]+=1; ind="  "*(len(self.list)-1)
            self.flush(ind+("- " if l[0]=="ul" else f"{l[1]}. "))
        elif tag in("ul","ol"):
            if self.list: self.list.pop()
        elif tag=="blockquote": self.flush("> "); self.bq-=1
        elif tag=="pre":
            t="".join(self.buf).strip("\n"); self.buf=[]; self.pre=False
            self.out.append("```\n"+t+"\n```")
        elif tag=="a":
            h=self.href.pop() if self.href else None
            if h: self.buf.append(f"]({h})")
        elif tag in("strong","b"): self.buf.append("**")
        elif tag in("em","i"): self.buf.append("*")
        elif tag=="code" and not self.pre: self.buf.append("`")
    def handle_data(self,d):
        if self.in_art and not self.skip: self.buf.append(d)

p=P(); p.feed(open(sys.argv[1],encoding="utf-8",errors="replace").read()); p.flush()
sys.stdout.write("\n\n".join(p.out)+"\n")
