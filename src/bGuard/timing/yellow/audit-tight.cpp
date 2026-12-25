#define YELLOW_AUDIT
#include "proof.cpp"

// Independent probe outputs for exact BigInt tests. Mixtures with a dropped
// trajectory stress the complement direction. rows 0..6 are deterministic.
U available(int r,int h,int d){
 int t=min(14,d+int(d>=h));
 return {(2+r%3)*t/14,(3+(r/3)%2)*t/14,(2+(r/2)%2)*t/14};
}
int main(int argc,char** argv){
 assert(argc==2);
 load(argv[1]);
 for(int r=0;r<1000;r++){
   int j=r%14;
   I mass=j<7?M:5*S;
   row(0,r)[units.index(available(j,1,14))]=mass;
   for(int h=1;h<=7;h++)for(int d=1;d<14;d++)
      row(h,r)[units.index(available(j,h,d))]+=mass;
 }
 Policy fixed(601*shape.n,3);
 for(int s=300;s<600;s++)shape.visit([&](int i,U used){
   int c=used[0]+used[1]+used[2];
   if(c<7)fixed[s*shape.n+i]=(s/10+c+1)%3;
 });
 for(int y:{1,3,7,9}){
   YELLOW=y-1;
   best={};tree={};
   score(realize(fixed,300),1);
   for(int h=1;h<=7;h++)for(int r=0;r<14;r++)
     cout<<"N "<<y<<" "<<h<<" "<<r<<" "<<best[h-1][r]<<"\n";
   YELLOW=y;
   for(int s:{100,110,127,131,140,148,149}){
     waitUpper(s);
     for(int h=1;h<=7;h++)for(int r=0;r<14;r++)
       cout<<"W "<<s<<" "<<y<<" "<<h<<" "<<r<<" "<<upperUniversal[h-1][r]<<" "<<upperTight[h-1][r]<<"\n";
   }
 }
}
