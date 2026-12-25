// No service, forecast, or previously generated tables are loaded here.
#define YELLOW_AUDIT
#include "proof.cpp"
void checkShift(){
 // Synthetic values exercise every cell, even those with zero game benefit.
 for(int i=0;i<shape.n;i++)for(int j=0;j<L;j++)
  complement[i*L+j]=(I(104729)*i+I(79043)*j+I(1331)*i*j)%(I(1)<<Gbits);
 const Law a={{pack(0,7,9),S/4},{pack(18,21,17),S/2},{pack(29,9,11),S/4}};
 const Law b={{pack(9,19,15),S/8},{pack(22,10,8),3*S/8},{pack(14,1,3),S/2}};
 for(int f=0;f<3;f++){
  auto found=shifted(a,f,post(b,2-f));
  for(int r=0;r<9000;r++){
   I expected=0;
   for(auto start:a){
    U x=unpack(start.key),u={}; I subtotal=0;
    x[0]+=r%10;x[1]+=r/10%10;x[2]+=r/100;
    for(int k=0;k<3;k++)u[k]=x[k]/10+(k<2?f:0);
    for(auto end:b){
     U z=unpack(end.key),w={};
     for(int k=0;k<3;k++)w[k]=(x[k]+z[k])/10+(k<2?2:0)-u[k];
     int i=(u[0]*12+u[1])*15+u[2],j=(w[0]*12+w[1])*6+w[2];
     I v=(I(104729)*i+I(79043)*j+I(1331)*i*j)%(I(1)<<Gbits);
     subtotal+=v*end.mass;
    }
    expected+=(subtotal/S)*start.mass;
   }
   assert(found[r]==expected);
  }
 }
 V raw(Volume);
 for(auto point:a)raw[point.key]=point.mass;
 cumulate(raw);
 for(int r=0;r<1000;r++){
  U delta={r%10,r/10%10,r/100};
  units.visit([&](int,U u){
   I expected=0;
   for(auto point:a){
    U x=unpack(point.key);
    for(int k=0;k<3;k++)x[k]=(x[k]+delta[k])/10;
    if(u==x)expected+=point.mass;
   }
   assert(query(raw,u,delta)==expected);
  });
 }
}
int main(int argc,char **argv){
 assert(argc==2);load(argv[1]);prepare();
 Grid start({2,2,4}),suffix({1,1,2});
 start.visit([&](int,U u){suffix.visit([&](int,U w){
  auto h=complement[shape.index(u)*L+units.index(w)];
  cout<<"F "<<u[0]<<" "<<u[1]<<" "<<u[2]<<" "<<w[0]<<" "<<w[1]<<" "<<w[2]<<" "<<h<<"\n";
 });});
 V fail=failProb();
 Grid({3,3,14}).visit([&](int,U u){
  cout<<"B "<<u[0]<<" "<<u[1]<<" "<<u[2]<<" "<<fail[shape.index(u)]<<"\n";
 });
 Policy fixed(601*shape.n,3);
 for(int s=100;s<600;s++)shape.visit([&](int i,U u){
  int count=u[0]+u[1]+u[2];
  if(count<6)fixed[s*shape.n+i]=(s/10+count+1)%3;
 });
 for(int sid:{100,110,130,149})for(int y:{1,3,7,9}){
  YELLOW=y;auto z=realize(fixed,sid);
  Grid({2,2,1}).visit([&](int,U u){
   int j=units.index(u);
   cout<<"R "<<sid<<" "<<u[0]<<" "<<u[1]<<" "<<u[2]+y<<" "<<z.full[j]<<" "<<z.early[j]<<"\n";
  });
 }
 checkShift();
}
