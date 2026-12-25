#define PROBE
#include "verify.cpp"
int main() {
  load(".");
  Law future = {{pack(10, 0, 0), S / 2}, {pack(10, 10, 0), S / 4}, {pack(0, 0, 10), S / 4}};
  Eval e;
  for (auto c : {0, 1, 2, 3})
    for (auto d : {1, 2, 7, 8, 9, 10, 11, 12, 13, 14}) {
      e.setup(c, d);
      e.prepare(post(future, 0), 0);
      for (U x : {U{1, 1, 0}, U{2, 0, 2}, U{2, 2, 1}, U{4, 2, 2}, U{7, 1, 3}, U{2, 4, 2}}) {
        int i = inv.index(x);
        auto z = e.score(i, true);
        for (int j = 0; j < 2; j++)
          cout << c << " " << d << " " << j << " " << x[0] << " " << x[1] << " " << x[2] << " " << z.v[j]
               << "\n";
      }
    }
}
