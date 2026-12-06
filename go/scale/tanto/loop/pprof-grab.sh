#!/usr/bin/env bash
# pprof-grab.sh <alias-substring> <outdir> <tag>: pulls a 5s CPU + heap profile
# of the process whose health alias contains <alias-substring>, through
# GET /probler/0/Health?body={"aUuid":...,"pprofCollect":true}.
B=${BASE:-https://localhost:2443}
T=$(curl -sk -X POST $B/auth -d '{"user":"admin","pass":"abAdmin123!"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
enc() { python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))' "$1"; }
U=$(curl -sk -m30 -H "Authorization: Bearer $T" "$B/probler/0/Health?body=$(enc '{"text":"select * from L8Health"}')" |
  python3 -c 'import sys,json;[print(x["aUuid"]) for x in json.load(sys.stdin).get("list",[]) if sys.argv[1] in x.get("alias","")]' "$1" | head -1)
[ -z "$U" ] && { echo "no $1"; exit 1; }
mkdir -p "$2"
curl -sk -m120 -H "Authorization: Bearer $T" "$B/probler/0/Health?body=$(enc "{\"aUuid\":\"$U\",\"pprofCollect\":true}")" |
  python3 -c '
import sys,json,base64
d=json.load(sys.stdin); x=(d.get("list") or [{}])[0]
for k,f in (("pprofCpu","cpu"),("pprofMemory","heap")):
    if x.get(k): open(sys.argv[1]+"/"+sys.argv[2]+"-"+f+".pb.gz","wb").write(base64.b64decode(x[k]))
print(sys.argv[2], "cpu" if x.get("pprofCpu") else "NO-cpu", "heap" if x.get("pprofMemory") else "NO-heap")' "$2" "$3"
