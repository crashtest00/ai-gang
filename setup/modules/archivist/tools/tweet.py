"""Print a tweet's text from api.fxtwitter.com JSON on stdin, exactly as returned."""
import sys, json
t = json.load(sys.stdin)["tweet"]
sys.stdout.write(t["text"])
