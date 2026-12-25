#define PROBE
#include "verify.cpp"

// Use the final three dates with nontrivial carry between piece residues.
// Every possible next receipt allows one use on the SR10 stage.
int main() {
  load(".");
  Sweep sweep;
  int sample;
  while (cin >> sample) {
    Law days[3];
    for (auto &day : days) {
      for (int i = 0; i < 2; ++i) {
        int b, p, y;
        assert(cin >> b >> p >> y);
        assert(min({b, p, y}) >= 0 && max({b, p, y}) >= 10 && max({b, p, y}) <= 25);
        day.push_back({pack(b, p, y), K / 2});
      }
    }
    for (int c : {0, 1, 2, 3}) {
      auto &e = sweep.e;
      sweep.tot = {};
      Law prefix = {{0, S}};
      for (int d = 12; d <= 14; ++d) {
        prefix = step(prefix, days[d - 12]);
        Law tail = {{0, S}};
        for (int r = d + 1; r <= 14; ++r)
          tail = step(tail, days[r - 12]);
        sweep.sum(c, d, 0, prefix, post(tail, 0));
      }
      // The one-off allowance is normally included at date 1.
      for (int j = 0; j < 2; ++j)
        for (int r : {0, 9, 90, 900, 999, 123, 756}) {
          I z = e.cover() + ceildiv(sweep.tot[j][r], S * (c == 3 ? 1 : c + 1));
          cout << sample << ' ' << c << ' ' << j << ' ' << r << ' ' << z << '\n';
        }
    }
  }
}
