"""Independent exact small-game checks and deterministic 90-pair extraction."""
from fractions import Fraction as F
from functools import cache
from hashlib import sha256
from pathlib import Path
import csv,sys
Q=1<<40
root=Path(sys.argv[1])
for file,pin in [
 ('law.txt','d5f747558374a4fc889146998ff18504a5f7acb32d5ffd749c1e1bf8f2b288bb'),
 ('stop.tsv','83b23c09ddba4f4fd35b005b4087245a28a68caf5846ad6efba061d1d7b9d809')]:
 assert sha256((root/file).read_bytes()).hexdigest()==pin
if sys.argv[2]=='pins':sys.exit(0)

def independent():
 lines=iter((root/'law.txt').read_text().splitlines())
 for _ in range(5):
  for _ in range(int(next(lines))):next(lines)
 edge=[[tuple(map(int,next(lines).split())) for _ in range(3)] for _ in range(600)]
 assert not list(lines)
 gamma=F(14,400)
 def reduce(u,k):return tuple(x-(j==k) for j,x in enumerate(u))
 def step(s,k,fn):
  p,g,n=edge[s][k]
  return F(p,1000)*fn(g)+F(1000-p,1000)*fn(n)
 @cache
 def static(s,u):
  if s==600:return F(1)
  return max((step(s,k,lambda z:static(z,reduce(u,k))) for k in range(3) if u[k]),default=F())
 @cache
 def paired(s,u,w):
  if s==600:return 1+gamma
  return max([static(s,tuple(x+y for x,y in zip(u,w)))]+
   [step(s,k,lambda z:paired(z,reduce(u,k),w)) for k in range(3) if u[k]])
 @cache
 def failure(s,u):
  if s>=450:return F()
  return max((F(1000-edge[s][k][0],1000)*failure(edge[s][k][2],reduce(u,k))
              for k in range(3) if u[k]),default=F(1))
 @cache
 def reservation(s,u,n,final):
  if s==600:return F(1)
  k=(s//10+n+1)%3
  if n==6 or not u[k]:return static(s,u) if final else F()
  return step(s,k,lambda z:reservation(z,reduce(u,k),n+1,final))
 count={'F':0,'B':0,'R':0}
 for line in (root/'probes').read_text().splitlines():
  kind,*row=line.split();v=list(map(int,row));count[kind]+=1
  if kind=='F':
   exact=1+gamma-paired(300,tuple(v[:3]),tuple(v[3:6]))
   assert 0<=exact-F(v[6],1<<26)<F(2,1<<26)
  if kind=='B':assert 0<=F(v[3],Q)-failure(300,tuple(v[:3]))<F(32,Q)
  if kind=='R':
   for flag,mass in zip([True,False],v[4:]):
    assert 0<=reservation(v[0],tuple(v[1:4]),0,flag)-F(mass,Q)<F(512,Q)
 assert count=={'F':540,'B':240,'R':288}
 print('Exact rational checks',count,'and 27000 direct shifts, 2304000 marginal cells passed.')
if sys.argv[2]=='probe':
 independent();sys.exit(0)
assert sys.argv[2]=='export'
with (root/'margins.tsv').open() as f: rows=list(csv.DictReader(f,delimiter='\t'))
assert len(rows)==90
lines=['// v4 fixed mixture, 10..99 yellow pieces. [Minimum R state, utility ticks / 2^40].',
       'export const yellowByPieces = [']
total=0;worst=Q
for i,row in enumerate(rows,10):
 y,s,t,h,r,tag,w,previous=map(int,row.values())
 assert y==i and 100<=s<=w<=149 and 1<=h<=7 and r//100==i%10
 assert tag==0 or (tag//1000 in (1,4,6) and tag%1000 in (222,777))
 assert 400*previous<=Q<400*t and t<=Q
 if i%10==0:lines.append(f'  // {i}..{i+9}')
 lines.append(f'  [{s},{t}],')
 total+=150-s;worst=min(worst,t)
(root/'yellowByPieces.ts').write_text('\n'.join(lines+ ['] as const;','']))
print('Verified state/count combinations',total,'of 4500, minimum margin',F(400*worst-Q,400*Q))
