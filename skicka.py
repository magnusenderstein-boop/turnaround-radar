import json, math, os, requests
RADAR_URL = "https://turnaround-radar.onrender.com"
KEY = "tr24-import-K7pQ92xWl5vN"
def clean(o):
    if isinstance(o, float) and (math.isnan(o) or math.isinf(o)): return None
    if isinstance(o, dict): return {k: clean(v) for k, v in o.items()}
    if isinstance(o, list): return [clean(v) for v in o]
    return o
data = clean(json.load(open("radar_data.json", encoding="utf-8")))
print("Skickar", len(data.get("companies", [])), "bolag ...")
r = requests.post(RADAR_URL + "/api/import", headers={"X-Import-Key": KEY}, json=data, timeout=180)
print("Server-svar:", r.status_code, r.text[:200])
