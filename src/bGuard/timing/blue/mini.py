"""Exact adaptive search on small future trees, allowing voluntary stops."""
import sys
from functools import lru_cache
from fractions import Fraction as F
from pathlib import Path
from itertools import chain, product

def fixed(*paths):
    return [(u,u) for u in paths]

trees = [
    [((10,10,0),(10,0,10)), ((10,0,0),(0,10,0)), ((10,0,0),(0,10,10))],
    fixed((20,10,20),(10,10,10),(10,10,10)),
    fixed((0,10,20),(0,0,10),(0,10,10)),
    fixed((10,10,0),(0,10,20),(0,0,20)),
    [((14,3,7),(1,10,3)), ((7,12,2),(0,10,16)), ((13,0,8),(0,11,10))],
    [((13,7,9),(7,13,9)), ((10,11,3),(2,3,10)), ((18,9,0),(3,13,9))],
    [((10,5,9),(7,12,2)), ((7,13,18),(1,11,14)), ((17,0,14),(10,10,10))],
]
if sys.argv[1]=='--emit':
    for n,tree in enumerate(trees):
        print(n,*chain.from_iterable(chain.from_iterable(tree)))
    sys.exit(0)

edge=[tuple(map(int,v.split())) for v in Path('law.txt').read_text().splitlines()[-1800:]]
def wait(day,s,x):
    def reward(v):return value(day+1,s,tuple(a+b for a,b in zip(x,v)))
    return sum(map(reward,arrivals[day]))/2-F(1,400)
def act(day,s,x,k):
    p,g,m=edge[s*3+k]
    rem=tuple(n-10*(k==i) for i,n in enumerate(x))
    return F(p,1000)*value(day,g,rem)+F(1000-p,1000)*value(day,m,rem)
@lru_cache(None)
def value(day,s,x):
    if s==600:return F(1)
    choices=[F(0)]+[act(day,s,x,k) for k,n in enumerate(x) if n>=10]
    if day<3:choices.append(wait(day,s,x))
    return max(choices)

rows={}
for row in Path(sys.argv[1]).read_text().splitlines():
    n,c,j,r,z=map(int,row.split())
    assert (n,c,j,r) not in rows
    rows[n,c,j,r]=F(z,1<<30)
trials=[]
for n,arrivals in enumerate(trees):
    value.cache_clear()
    for j,r in product((0,1), (0,9,90,900,999,123,756)):
        initial=10+r%10,r//10%10,r//100
        delta=wait(0,j*150,initial)-act(0,j*150,initial,0)
        bounds=[rows.pop((n,c,j,r)) for c in range(4)]
        assert delta<=min(bounds),(n,j,r,delta,bounds)
        trials.append(delta)
assert not rows and min(trials)<0<max(trials) and 0 in trials
print('Exact three-arrival tests',len(trials),'upper inequalities',4*len(trials),
      'negative',sum(z<0 for z in trials),'zero',trials.count(0),'positive',sum(z>0 for z in trials))
