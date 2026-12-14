"""memory-proposer: the proposal model's container (Assertions REQ-05, REQ-13).

Not a Django app. reporter.py runs inside the container; prove.py is gate
G0's runner (proof.sh). Both use the standard library only, so the image
installs no Python package.
"""
