// Rebuild v4 H14 bounds on WAIT minus NOW for 10..99 yellow pieces.
// All decision arithmetic is integer. The timer only reports generation cost.
// Input files are emitted by the existing model.mjs and pinned by audit.py.
#include <algorithm>
#include <array>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <string>
#include <map>
#include <vector>
using namespace std;
using I=uint64_t;using Z=__uint128_t;using U=array<int,3>;using V=vector<I>;
constexpr I Q=I(1)<<40,S=I(1)<<36,K=I(1)<<27,M=7*S;
constexpr I ceildiv(Z n,I d){return I((n+d-1)/d);}
constexpr I toll=ceildiv(14*Q,400),tollLo=14*Q/400;
constexpr int B=32,P=12,Y=6,L=B*P*Y;
int YELLOW;
struct Edge{I r;int g,n;} E[600][3];
struct Grid{
 U maxU;int a,b,n;
 Grid(U u):maxU(u),a((u[1]+1)*(u[2]+1)),b(u[2]+1),n((u[0]+1)*a){}
 int index(U u)const{return u[0]*a+u[1]*b+u[2];}
 U at(int i)const{return {i/a,i%a/b,i%b};}
 int step(int k)const{return k==0?a:k==1?b:1;}
 bool valid(U u)const{return 0<=u[0]&&u[0]<=maxU[0]&&0<=u[1]&&u[1]<=maxU[1]&&0<=u[2]&&u[2]<=maxU[2];}
 template<typename F>void visit(F fn)const{int i=0;for(int x=0;x<=maxU[0];++x)for(int y=0;y<=maxU[1];++y)for(int z=0;z<=maxU[2];++z)fn(i++,U{x,y,z});}
};
const Grid shape({B-1,P-1,Y-1+9}),units({B-1,P-1,Y-1});
V staticLo(601*shape.n);
int earliest[7];I stopTicks[7];
struct Point{int key;I mass;};
using Law=vector<Point>;
constexpr int X=320,W=120,Zdim=62,Volume=X*W*Zdim;
int pack(int b,int p,int y){return b+X*(p+W*y);}
U unpack(int k){return {k%X,(k/X)%W,k/(X*W)};}
Law kernels[5];
auto started=chrono::steady_clock::now();
double elapsed(){return chrono::duration<double>(chrono::steady_clock::now()-started).count();}
void load(const string& dir){
 ifstream laws(dir+"/law.txt"),stops(dir+"/stop.tsv");
 for(auto &a:kernels){
  int n;assert(laws>>n);I m=0;
  while(n--){
   int b,p,y;I x;assert(laws>>b>>p>>y>>x);
   assert(0<=b&&b<=40&&0<=p&&p<=16&&0<=y&&y<=16);
   if(x)a.push_back({pack(b,p,y),x});
   m+=x;
  }
  assert(m<=K);
 }
 for(auto &row:E)for(auto &x:row)assert(laws>>x.r>>x.g>>x.n);
 for(int s=100;s<150;s++)assert(E[s][2].r==1000&&E[s][2].g==300);
 for(int i=0;i<7;i++){
  int h;assert(stops>>h>>earliest[i]>>stopTicks[i]);
  assert(h==i+1&&earliest[i]>0&&earliest[i]<=13);
 }
 fill_n(&staticLo[600*shape.n],shape.n,Q);
 for(int s=599;s>=100;--s){
  if(150<=s&&s<300)continue;
  shape.visit([&](int i,U v){
   I best=0;
   for(int k=0;k<3;k++)if(v[k]){
    int j=i-shape.step(k);
    auto [p,g,n]=E[s][k];
    best=max(best,p*staticLo[g*shape.n+j]+(1000-p)*staticLo[n*shape.n+j]);
   }
   staticLo[s*shape.n+i]=best/1000;
  });
 }
}
// Truncating the positive convolutions discards mass, never redistributes it.
// The largest input coordinate plus one kernel fits strictly below X,W,Zdim.
Law step(const Law &prev,const Law &kernel){
 static vector<I> work(X*W*Zdim);
 fill(work.begin(),work.end(),0);
 for(auto &v:kernel){
  I *base=work.data()+v.key;
  for(auto &r:prev)base[r.key]+=r.mass*v.mass;
 }
 Law r;
 for(int y=0;y<46;y++)for(int p=0;p<83;p++)for(int b=0;b<280;b++){
   int i=pack(b,p,y);I x=work[i]>>27;
   if(x)r.push_back({i,x});
 }
 return r;
}
using Matrix=map<int,array<I,1000>>;
// For each prefix residue t tabulate the remaining full units w.
// Each suffix atom splits [0,9]^3 into at most eight constant boxes.
Matrix post(const Law& a,int f){
 map<int,array<int64_t,1331>> diff;

 for(auto &v:a){
  auto [b,p,y]=unpack(v.key);
  int ub=b/10+f,up=p/10+f,uy=y/10;
  int cut[3]={10-b%10,10-p%10,10-y%10};
  for(int mask=0;mask<8;mask++){
    int xb=mask&1,xp=(mask>>1)&1,xy=mask>>2;
    int l0=xb?cut[0]:0,l1=xp?cut[1]:0,l2=xy?cut[2]:0;
    if(l0==10||l1==10||l2==10)continue;
    int h0=xb?10:cut[0],h1=xp?10:cut[1],h2=xy?10:cut[2];
    U w={ub+xb,up+xp,uy+xy};assert(units.valid(w));
    auto &t=diff[units.index(w)];
    int64_t z=v.mass;
    t[l0+11*l1+121*l2]+=z;t[h0+11*l1+121*l2]-=z;t[l0+11*h1+121*l2]-=z;t[h0+11*h1+121*l2]+=z;
    t[l0+11*l1+121*h2]-=z;t[h0+11*l1+121*h2]+=z;t[l0+11*h1+121*h2]+=z;t[h0+11*h1+121*h2]-=z;
  }
 }
 Matrix B;
 for(auto &[w,t]:diff){
   auto &r=B[w];
   for(int y=0;y<10;y++)for(int p=0;p<10;p++)for(int b=1;b<10;b++){int j=b+11*p+121*y;t[j]+=t[j-1];}
   for(int y=0;y<10;y++)for(int p=1;p<10;p++)for(int b=0;b<10;b++){int j=b+11*p+121*y;t[j]+=t[j-11];}
   for(int y=0;y<10;y++)for(int p=0;p<10;p++)for(int b=0;b<10;b++){
    int j=b+11*p+121*y;if(y)t[j]+=t[j-121];assert(t[j]>=0&&I(t[j])<=S);
    r[b+10*p+100*y]=t[j];
   }
 }
 return B;
}
// G(a+t) = lower E_B[1 + gamma - F(u,w)] after spending one yellow.
// u=floor((a+t)/10), w=floor((a+t+B)/10)-u; fixed awards are incorporated separately.
constexpr int Gbits=26;
using Scores=array<array<I,1000>,7>;
array<Scores,9> now;
V marginal(8*1000*L);
I* row(int h,int r){return marginal.data()+(h*1000+r)*L;}
vector<uint32_t> complement(shape.n*L);
void prepare(){
 I work=0;
 units.visit([&](int i,U extra){
  Grid H({B-1-extra[0],P-1-extra[1],Y-1+8-extra[2]});
  int C=H.n;
  V v(301*C);
  fill_n(&v[300*C],C,Q+toll);
  work+=300*C;
  int add=shape.index(extra);
  for(int s=599;s>=300;--s){
   auto cur=&v[(s-300)*C];auto base=&staticLo[s*shape.n+add];
   H.visit([&](int z,U rem){
    // Static P loses at most one tick per remaining use (depth <=56).
    // Holding the unspent stock until the terminal day is always allowed.
    I best=min(Q,base[shape.index(rem)]+64);
    for(int k=0;k<3;k++)if(rem[k]){
     auto [p,g,n]=E[s][k];int j=z-H.step(k);
     I a=p*v[(g-300)*C+j]+(1000-p)*v[(n-300)*C+j];
     best=max(best,(a+999)/1000);
    }
    cur[z]=best;
   });
  }
  // Store the positive complement rounded down. Out-of-grid cells stay zero.
  H.visit([&](int j,U u){
   if(v[j]<Q+tollLo)complement[shape.index(u)*L+i]=(Q+tollLo-v[j])>>(40-Gbits);
  });
 });
 cerr<<"F work "<<work<<" elapsed "<<elapsed()<<"\n";
}
// The yellow shift 0..89 is the actual initial stock after spending ten.
// Evaluate all blue and purple residues jointly by a 3-D cross-correlation.
// Both positive contractions fit below 2^63 because 2^36 * 2^26 * 1.035 < 2^63.
array<I,9000> shifted(const Law& a,int fixed,const Matrix& suffix){
 static vector<uint32_t> G(X*W*140);
 array<int,B*P> height={};
 for(const auto &v:a){
  auto [b,p,y]=unpack(v.key);
  for(int k=0;k<4;k++){
    int i=(fixed+b/10+(k&1))*P+fixed+p/10+(k>>1);
    assert(i<B*P);
    height[i]=max(height[i],y/10+10);
  }
 }
 for(int x=0;x<B*P;x++)for(int y=0;y<height[x];y++){
  int b=x/P,p=x%P,u=shape.index({b,p,y});
  array<I,1000> total={};
  for(auto &[w,z]:suffix){
   const I x=complement[u*L+w];if(!x)continue;
   for(int i=0;i<1000;i++)total[i]+=x*z[i];
  }
  int offset=pack(10*(b-fixed),10*(p-fixed),10*y);
  for(int j=0;j<1000;j++)G[offset+pack(j%10,(j/10)%10,j/100)]=total[j]>>36;
 }
 array<I,9000> out={};
 for(auto &r:a){
  auto *p=G.data()+r.key;
  for(int y=0;y<90;y++)for(int k=0;k<10;k++){
    auto src=p+pack(0,k,y);
    auto dst=out.data()+100*y+10*k;
    for(int x=0;x<10;x++)dst[x]+=r.mass*src[x];
  }
 }
 return out;
}
void cumulate(V& v){
 for(int k=0;k<Volume;k++)if(k%X)v[k]+=v[k-1];
 for(int k=0;k<Volume;k++)if((k/X)%W)v[k]+=v[k-X];
 for(int k=X*W;k<Volume;k++)v[k]+=v[k-X*W];
}
I query(V const& v,U u,U r){
 int l[3],h[3];
 for(int k=0;k<3;k++){l[k]=10*u[k]-r[k]-1;h[k]=l[k]+10;}
 auto at=[&](int x,int y,int z)->I{return x<0||y<0||z<0?0:v[pack(x,y,z)];};
 auto rect=[&](int z){return at(h[0],h[1],z)-at(l[0],h[1],z)
                        -(at(h[0],l[1],z)-at(l[0],l[1],z));};
 return rect(h[2])-rect(l[2]);
}
V failProb(){
 V fail(shape.n);
 shape.visit([&](int i,U u){
  if(!i){fail[0]=Q;return;}
  int xp=2*u[0]+5*u[1]+10*u[2];
  if(xp>=150)return;
  I top=0;
  for(int k=0;k<3;k++)if(u[k]){
   int prev=300+xp-(k==0?2:k==1?5:10);
   top=max(top,(1000-E[prev][k].r)*fail[i-shape.step(k)]);
  }
  fail[i]=(top+999)/1000;
 });
 return fail;
}
// The cohort is fixed across both intervals. Combine its conditional
// contributions only after multiplying the two projected laws.
// raw[0] is the final marginal, 1..7 are the sums of days 1..13 for
// each phase, 8..14 the marginals used in the respective abort corrections.
void upperBound(){
 prepare();
 vector<V> raw(15,V(Volume));
 array<array<Z,9000>,7> values={};
 const int weights[]={1,2,3,1};
 for(int c=0;c<4;c++){
  int prior=weights[c];Law a[15][3];a[0][0].push_back({0,S});
  for(int d=1;d<=14;d++){
   a[d][0]=step(a[d-1][0],kernels[c]);
   for(int i=1;i<=(d+6)/7;i++)a[d][i]=step(a[d][i-1],kernels[4]);
  }
  for(int d=0;d<=14;d++){
    map<pair<int,int>,int> masks;
    for(int h=1;h<=7;h++){
     int wk=h%7+1;
     int shops=(d>=h)+(d>=h+7),fixed=(d>=wk)+(d>=wk+7);
     masks[{shops,fixed}]|=1<<(h-1);
    }
    for(auto [k,mask]:masks){
     auto [shops,fixed]=k;
     auto &left=a[d][shops]; int offset=pack(10*fixed,10*fixed,0);
     auto add=[&](int j){
       for(auto &v:left)raw[j][offset+v.key]+=v.mass*prior;
     };
     if(d==14){assert(mask==127);add(0);continue;}
     auto right=post(a[14-d][2-shops],2-fixed);
     auto amount=shifted(left,fixed,right);
     for(int h=0;h<7;h++)if(mask&(1<<h)){
      if(d>0)add(h+1);
      if(d==earliest[h])add(h+8);
      for(int r=0;r<9000;r++)values[h][r]+=Z(prior)*amount[r];
     }
    }
  }
  cerr<<"cohort "<<c<<" elapsed "<<elapsed()<<endl;
 }
 const auto fail=failProb();
 for(int j=0;j<15;j++){
  auto &v=raw[j];cumulate(v);
  I scale=(j>0&&j<8)?13*M:M;
  assert(v.back()<=scale&&v.back()>scale*99/100);
  for(int r=0;r<1000;r++){
   U rem={r%10,(r/10)%10,r/100};I total=0;array<Z,9> good={};
   units.visit([&](int i,U u){
     I mass=query(v,u,rem);total+=mass;
     if(j<8)row(j,r)[i]=mass;
     else if(mass)for(int n=0;n<9;n++)good[n]+=Z(mass)*(Q-fail[shape.index(u)+n]);
   });
   assert(total==v.back());
   if(j>=8)for(int n=0;n<9;n++){
    int h=j-8;
    I stop=ceildiv(Z(stopTicks[h])*(Q-I(good[n]/M)),400ull*(1ull<<26));
    I lower=I((values[h][r+1000*n]*Q)/(Z(7*14)<<(36+Gbits)));
    assert(lower<=Q+toll);
    // 1 - E[1+gamma-F] is the upper before voluntary abandonment.
    now[n][h][r]=max(Q,lower)-lower+stop;
   }
  }
 }
 cerr<<"upper bound seconds "<<elapsed()<<endl;
}
// A fixed reservation decision tree chosen in advance from a reference stock law
// is a valid non-anticipating policy at every actual carry and calendar.
using Policy=vector<int8_t>;
struct Cell{U u;I m;};
// Build a non-anticipating menu. Any policy tree chosen here is feasible;
// its actual performance is evaluated independently for every input below.
Policy train(int h,int r){
 V acc(shape.n);
 vector<Cell> terminal;
 units.visit([&](int i,U u){
  u[2]+=YELLOW;
  I last=row(0,r)[i];acc[shape.index(u)]=400*last+row(h,r)[i];
  if(last)terminal.push_back({u,last});
 });
 for(int k=0;k<3;k++)for(int i=shape.n-1;i>=0;--i){
    int rem=(i/shape.step(k))%(shape.maxU[k]+1);
    if(rem<shape.maxU[k])acc[i]+=acc[i+shape.step(k)];
 }
 assert(acc[0]);
 V value(601*shape.n);
 for(int i=0;i<shape.n;i++)value[600*shape.n+i]=I((Z(acc[i])*Q)/(400*M));
 struct Gap{int index;I m;};
 vector<array<vector<Gap>,4>> cells(shape.n);
 vector<int> indices;
 shape.visit([&](int i,U u){
   if(!acc[i])return;
   indices.push_back(i);
   for(auto &v:terminal)if(v.u[0]>=u[0]&&v.u[1]>=u[1]&&v.u[2]>=u[2]){
    cells[i][3].push_back({shape.index(v.u)-i,v.m});
    for(int k=0;k<3;k++)if(v.u[k]==u[k])cells[i][k].push_back({shape.index(v.u)-i,v.m});
   }
 });
 Policy policy(601*shape.n,3);
 for(int s=599;s>=100;--s){
   if(150<=s&&s<300)continue;
   for(int i:indices){
    Z fallback=0;
    for(auto &x:cells[i][3])fallback+=Z(x.m)*staticLo[s*shape.n+x.index];
    I best=I(fallback/M);
    U u=shape.at(i);
    for(int k=0;k<3;k++){
     auto [p,g,n]=E[s][k];
     int j=i+shape.step(k);
     I low=u[k]==shape.maxU[k]?0:(p*value[g*shape.n+j]+(1000-p)*value[n*shape.n+j])/1000;
     Z z=0;
     for(auto &x:cells[i][k])z+=Z(x.m)*staticLo[s*shape.n+x.index];
     low+=I(z/M);
     if(low>best){best=low;policy[s*shape.n+i]=k;}
    }
    value[s*shape.n+i]=best;
   }
 }
 return policy;
}
struct Outcome {
 V full,early;
};
// Propagate unlimited-stock roll masses downward. For a finite inventory,
// only the first blocked node can contribute the terminal static fallback.
Outcome realize(const Policy& action,int sid){
 V occupancy(601*shape.n),full(shape.n);
 occupancy[sid*shape.n]=Q;
 for(int s=sid;s<600;s++){
  if(150<=s&&s<300)continue;
  shape.visit([&](int i,U u){
   I weight=occupancy[s*shape.n+i];
   if(!weight)return;
   int k=action[s*shape.n+i];
   if(k<3){
    auto [p,g,n]=E[s][k];int j=i+shape.step(k);
    assert(u[k]<shape.maxU[k]);
    occupancy[g*shape.n+j]+=weight*p/1000;
    occupancy[n*shape.n+j]+=weight*(1000-p)/1000;
   }
   U last=shape.maxU;if(k<3)last[k]=u[k];
   for(int b=u[0];b<=last[0];++b)for(int p=u[1];p<=last[1];++p)for(int q=u[2];q<=last[2];++q){
     int j=shape.index({b,p,q});
     full[j]+=I((Z(weight)*staticLo[s*shape.n+j-i])/Q);
   }
  });
 }
 V early(occupancy.begin()+600*shape.n,occupancy.end());
 for(int k=0;k<3;k++)for(int i=0;i<shape.n;i++){
    int rem=(i/shape.step(k))%(shape.maxU[k]+1);
    if(rem>0)early[i]+=early[i-shape.step(k)];
 }
 Outcome z{V(L),V(L)};
 units.visit([&](int i,U u){
   u[2]+=YELLOW;int j=shape.index(u);
   z.full[i]=full[j]+early[j];z.early[i]=early[j];assert(z.full[i]<=Q);
 });
 return z;
}
Scores best={},tree={};
Scores forced={},simple={};
// Integrate terminal completion and early completion separately. WAIT
// cannot earn the day-zero completion bonus, even if it owns yellow.
void score(const Outcome& z,int id){
 for(int r=0;r<1000;r++){
  Z final=0;
  const I *a=row(0,r);
  for(int i=0;i<L;i++)final+=Z(a[i])*z.full[i];
  for(int h=0;h<7;h++){
    Z sum=0;
    const I *w=row(h+1,r);
    for(int i=0;i<L;i++)sum+=Z(w[i])*z.early[i];
    I low=I((400*final+sum)/(400*M));
    assert(low>toll&&low<=Q+toll);
    low-=toll;
    if(low>best[h][r]){best[h][r]=low;tree[h][r]=id;}
  }
 }
}

// The first yellow reaches SR5 surely. To lower-bound NOW, force it and
// then defer the remainder until at least the first receipt. The very
// same reservation menu used to lower-bound WAIT is feasible here.
using Menu=vector<pair<int,Policy>>;
Menu buildMenu(int y){
 YELLOW=y;
 Menu menu;
 for(int h:{1,4,6})for(int r:{222,777}){
   menu.emplace_back(1000*h+r,train(h,r));
 }
 return menu;
}
void scoreMenu(const Menu& menu,int s){
 best={};tree={};
 Outcome hold{V(L),V(L)};
 units.visit([&](int i,U u){u[2]+=YELLOW;hold.full[i]=staticLo[s*shape.n+shape.index(u)];});
 score(hold,0);
 if(s==300)simple=best;
 for(auto &it:menu)score(realize(it.second,s),it.first);
 if(s==300)forced=best;
}

// Let D be a lower bound for expected terminal static failure and R
// the corresponding sum over days 1..13. WAIT must pay the first toll.
// The universal upper uses k=13/400. In the refined version early STOP
// with failure has an SR5 rescue. If its saved charge is t<=13/400 and
// the rescue probability is beta, then t-beta <= k*(1-beta) for
// k=max_d max(0,t_d-beta_d)/(1-13/400), with beta_d the SR5 rescue
// lower bound. This k works at every stopping epoch on this calendar.
// Hence WAIT <= 1 - first - (1-k)*D - R/400.
// Charge a full day to both policies. The forced NOW policy also waits
// for receipt one, so the actual first toll cancels in the difference.
I ceiling(I D,I R,I k){
 assert(D<=Q&&R<=13*Q&&k<=Q);
 return Q-Q/400-I((Z(400)*(Q-k)*D+Z(Q)*R)/(400*Q));
}
Scores upperUniversal={},upperTight={},upperStatic={};
void waitUpper(int s){
 V risk(L);
 units.visit([&](int i,U u){
   u[2]+=YELLOW;
   const I p=staticLo[s*shape.n+shape.index(u)];
   risk[i]=Q-min(Q,p+64);
 });
 for(int r=0;r<1000;r++){
   Z terminal=0;
   const I *last=row(0,r);
   for(int i=0;i<L;i++)terminal+=Z(last[i])*risk[i];
   I D=I(terminal/M);
   for(int h=0;h<7;h++){
     const I *p=row(h+1,r);Z middle=0;
     for(int i=0;i<L;i++)middle+=Z(p[i])*risk[i];
     I R=I(middle/M);
     const I universal=ceildiv(13*Q,400);
     const I tight=ceildiv(Z(stopTicks[h])*Q,387ull*(1ull<<26));
     assert(tight<=universal);
     I base=ceiling(D,R,universal), improved=ceiling(D,R,tight);
     assert(improved<=base&&improved>=forced[h][r]&&forced[h][r]>=simple[h][r]);
     upperUniversal[h][r]=base-forced[h][r];
     upperTight[h][r]=improved-forced[h][r];
     upperStatic[h][r]=base-simple[h][r];
   }
 }
}
using Signed=int64_t;
struct Range{
 Signed lower=Signed(Q),upper=-Signed(Q),old=-Signed(Q),stat=-Signed(Q);
 int lowR=0,lowH=0,upR=0,upH=0;
};
ofstream extraOutput;
void reportState(int s,const Scores& initial){
 array<Range,10> local={};
 for(int h=0;h<7;h++)for(int r=0;r<1000;r++){
    const Signed lower=Signed(best[h][r])-Signed(initial[h][r]);
    const Signed upper=Signed(upperTight[h][r]);
    assert(lower<=upper);
    auto &cell=local[r/100];
    if(lower<cell.lower){cell.lower=lower;cell.lowR=r;cell.lowH=h+1;}
    if(upper>cell.upper){cell.upper=upper;cell.upR=r;cell.upH=h+1;}
    cell.old=max(cell.old,Signed(upperUniversal[h][r]));
    cell.stat=max(cell.stat,Signed(upperStatic[h][r]));
 }
 for(int j=0;j<10;j++){
   auto &v=local[j];
   extraOutput<<10*YELLOW+j<<"\t"<<s<<"\t"<<v.lower<<"\t"<<v.upper<<"\t"<<v.old<<"\t"<<v.stat
      <<"\t"<<v.lowH<<"\t"<<v.lowR<<"\t"<<v.upH<<"\t"<<v.upR<<"\n";
 }
}
struct Worst {long long gap=Q;int h=0,r=0,policy=0,sid=0;};
array<array<Worst,10>,50> margins={};
void analyze(int y){
 auto &upper=now[y-1];
 auto menu=buildMenu(y);
 for(int s=149;s>=100;s--){
   scoreMenu(menu,s);
   waitUpper(s);
   reportState(s,upper);
   auto &row=margins[s-100];row={};
   for(int h=0;h<7;h++)for(int r=0;r<1000;r++){
    auto &cell=row[r/100];
    long long delta=(long long)best[h][r]-(long long)upper[h][r];
    if(delta<cell.gap)cell={delta,h+1,r,int(tree[h][r]),s};
   }
   // No monotonicity assumption: take the minimum over all later states.
   if(s<149)for(int d=0;d<10;d++)if(margins[s-99][d].gap<row[d].gap)row[d]=margins[s-99][d];
 }
 // Reuse this menu after the forced yellow of the next stock group.
 if(y<9)scoreMenu(menu,300);
 cerr<<"stock "<<10*y<<" elapsed "<<elapsed()<<endl;
 for(int d=0;d<10;d++){
  int j=0;while(j<50&&400*margins[j][d].gap<=(long long)Q)j++;
  auto &cell=margins[min(j,49)][d];
  cout<<10*y+d<<"\t"<<100+j<<"\t"<<(j<50?cell.gap:0)<<"\t"<<cell.h<<"\t"<<cell.r<<"\t"<<cell.policy<<"\t"<<cell.sid<<"\t"<<(j?margins[j-1][d].gap:0)<<"\n";
 }
}
#ifndef YELLOW_AUDIT
int main(int argc,char **argv){
 assert(argc==2);
 load(argv[1]);
 extraOutput.open(string(argv[1])+"/bounds.tsv");assert(extraOutput);
 extraOutput<<"yellowPieces\tsid\tlowerTicks\tupperTicks\tuniversalTicks\tstaticTicks\tlowDay\tlowResidue\thighDay\thighResidue\n";
 upperBound();
 {auto empty=buildMenu(0);scoreMenu(empty,300);}

 cout<<"yellowPieces\tfirstSid\tlowerTicks\tshopDay\tremainder\twitness\tworstSid\tpreviousTicks\n";
 for(int y=1;y<=9;y++)analyze(y);
 extraOutput.close();assert(extraOutput);
 cerr<<"finished "<<elapsed()<<endl;
}

#endif
