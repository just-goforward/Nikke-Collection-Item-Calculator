"""Independent exact-fraction check of the per-day Bellman relaxation."""
from fractions import Fraction as F
from functools import lru_cache
from pathlib import Path
from sys import argv
from itertools import product
cache=lru_cache(None)
D=1<<30
rows=Path('law.txt').read_text().splitlines()[-1800:]
edges=[tuple(map(int,z.split())) for z in rows]
blocks=[(0,50),(50,100),(100,150),(150,300),(300,450)]
suffix=[((1,0,0),F(1,2)),((1,1,0),F(1,4)),((0,0,1),F(1,4))]
def add(x,y):return tuple(a+b for a,b in zip(x,y))
def q(s,x,k,f):
    p,g,m=edges[3*s+k]
    u=tuple(n-(k==i) for i,n in enumerate(x))
    return F(p,1000)*f(g,u)+F(1000-p,1000)*f(m,u)
def keys(x):
    return [i for i,n in enumerate(x) if n]
@cache
def static(s,x):
    if s==600:return F(1)
    return max([F()] + [q(s,x,k,static) for k in keys(x)])
@cache
def regret(s,x,k):
    return sum(p*(static(s,add(x,w))-q(s,add(x,w),k,static)) for w,p in suffix)
def bound(c,d,j,x):
    root=150*j
    if d==14:return static(root,x)-q(root,x,0,static)
    alpha=500 if c else 850
    earlier=(1000-alpha)//5 if d>=9 else 0
    cover=F() if c else F(8,1000)
    if j:
        beta=(20,12,5,5)[c]
        w=({9:1,10:1,11:1,12:2,13:3}.get(d,0) if c==1
           else 0 if not c or d<9 else 3)
    else:
        beta=0
        w=(4 if d>=9 else 0) if c else (0 if d<2 else 2 if d<10 else 1)
    @cache
    def h(t,s,u):
        lo,hi=blocks[t]
        if s>=hi:return F()
        if not any(u):
            if s<lo:return F()
            payoff=sum(p*static(s,v) for v,p in suffix)
            return max(F(),F(14-d,400)-payoff-cover)
        price=F((1000 if s>=lo else earlier) if t==4 else (alpha if s>=lo else 0),1000)
        return max([F()]+[q(s,u,k,lambda a,b:h(t,a,b))-price*regret(s,u,k) for k in keys(u)])
    cost=F()
    for k in keys(x)[1:]:
        j0=3*j
        def val(t):return q(root,x,k,lambda a,b:h(t,a,b))
        a=val(j0)
        b=q(root,x,k,static)/400+sum(val(t) for t in ([4] if j else [1,2,4]))
        r=regret(root,x,k)
        cost=max(cost,b+max(F(),a-F(beta,20)*r)-F(w,20)*r)
    return cost
results=[]
for line in Path(argv[1]).read_text().splitlines():
    c,d,j,b,p,y,z=map(int,line.split())
    actual=bound(c,d,j,(b,p,y))
    e=F(z,D)-actual
    assert 0<=e<F(1,100000),(line,e)
    results.append(e)
assert len(results)==480
print('rational spot checks',len(results),'max outward slack',float(max(results)))
