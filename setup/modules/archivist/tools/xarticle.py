"""Render an X Article from api.fxtwitter.com JSON on stdin as markdown. Images are dropped."""
import sys, json

def utf16_slice(s, off, ln):
    b = s.encode("utf-16-le")
    return b[off*2:(off+ln)*2].decode("utf-16-le")

def render(block, entities):
    t = block["text"]
    typ = block["type"]
    if typ == "atomic":
        out = []
        for r in block["entityRanges"]:
            e = entities[r["key"]]
            e = e.get("value", e)
            if e["type"] == "MARKDOWN":
                out.append(e["data"]["markdown"].rstrip("\n"))
            elif e["type"] == "DIVIDER":
                out.append("---")
            elif e["type"] == "LINK":
                out.append(e["data"]["url"])
        return "\n\n".join(out)
    # bold ranges
    b = t.encode("utf-16-le")
    marks = {}
    for r in block["inlineStyleRanges"]:
        if r["style"] == "Bold":
            marks.setdefault(r["offset"], []).append("**")
            marks.setdefault(r["offset"] + r["length"], []).append("**")
    units = [b[i:i+2] for i in range(0, len(b), 2)]
    res = b""
    for i in range(len(units) + 1):
        if i in marks:
            res += "".join(marks[i]).encode("utf-16-le")
        if i < len(units):
            res += units[i]
    t = res.decode("utf-16-le")
    if typ == "header-two":
        return "## " + t
    if typ == "blockquote":
        return "> " + t
    return t

tweet = json.load(sys.stdin)["tweet"]
a = tweet["article"]
ents = a["content"]["entityMap"]
parts = [p for p in (render(b, ents) for b in a["content"]["blocks"]) if p]
sys.stdout.write("\n\n".join(parts) + "\n")
