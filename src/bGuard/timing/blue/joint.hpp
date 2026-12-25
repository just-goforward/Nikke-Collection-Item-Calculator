// Fixed-law convolution. Truncated mass is discarded and source fractions are floored.
#include <algorithm>
#include <array>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <map>
#include <vector>
using namespace std;
using I = uint64_t;
using Z = __uint128_t;
using U = array<int, 3>;
using V = vector<I>;
constexpr I Q = I(1) << 40, S = I(1) << 40, K = I(1) << 35, M = 7 * S;
constexpr I ceildiv(Z n, I d) { return I((n + d - 1) / d); }
constexpr int B = 32, P = 12, Y = 6, L = B * P * Y;
struct Edge {
  I r;
  int g, n;
} E[600][3];
struct Grid {
  U maxU;
  int a, b, n;
  Grid(U u) : maxU(u), a((u[1] + 1) * (u[2] + 1)), b(u[2] + 1), n((u[0] + 1) * a) {}
  int index(U u) const { return u[0] * a + u[1] * b + u[2]; }
  U at(int i) const { return {i / a, i % a / b, i % b}; }
  int step(int k) const { return k == 0 ? a : k == 1 ? b : 1; }
  bool valid(U u) const {
    return 0 <= u[0] && u[0] <= maxU[0] && 0 <= u[1] && u[1] <= maxU[1] && 0 <= u[2] && u[2] <= maxU[2];
  }
  template <typename F> void visit(F fn) const {
    int i = 0;
    for (int x = 0; x <= maxU[0]; ++x)
      for (int y = 0; y <= maxU[1]; ++y)
        for (int z = 0; z <= maxU[2]; ++z)
          fn(i++, U{x, y, z});
  }
};
const Grid units({B - 1, P - 1, Y - 1});
struct Point {
  int key;
  I mass;
};
using Law = vector<Point>;
constexpr int X = 320, W = 120, Zdim = 62, Volume = X * W * Zdim;
int pack(int b, int p, int y) { return b + X * (p + W * y); }
U unpack(int k) { return {k % X, (k / X) % W, k / (X * W)}; }
Law kernels[5];
auto started = chrono::steady_clock::now();
double elapsed() { return chrono::duration<double>(chrono::steady_clock::now() - started).count(); }
void load(const string &dir) {
  ifstream laws(dir + "/law.txt");
  for (auto &a : kernels) {
    int n;
    assert(laws >> n);
    I m = 0;
    while (n--) {
      int b, p, y;
      I x;
      assert(laws >> b >> p >> y >> x);
      assert(0 <= b && b <= 40 && 0 <= p && p <= 16 && 0 <= y && y <= 16);
      if (x)
        a.push_back({pack(b, p, y), x});
      m += x;
    }
    assert(m <= K);
  }
  for (auto &row : E)
    for (auto &x : row)
      assert(laws >> x.r >> x.g >> x.n);
}
// Truncating the positive convolutions discards mass, never redistributes it.
// The largest input coordinate plus one kernel fits strictly below X,W,Zdim.
Law step(const Law &prev, const Law &kernel) {
  static vector<Z> work(X * W * Zdim);
  fill(work.begin(), work.end(), 0);
  for (auto &v : kernel) {
    Z *base = work.data() + v.key;
    for (auto &r : prev)
      base[r.key] += Z(r.mass) * v.mass;
  }
  Law r;
  for (int y = 0; y < 46; y++)
    for (int p = 0; p < 83; p++)
      for (int b = 0; b < 280; b++) {
        int i = pack(b, p, y);
        I x = work[i] >> 35;
        if (x)
          r.push_back({i, x});
      }
  return r;
}
using Matrix = map<int, array<I, 1000>>;
// For each prefix residue t tabulate the remaining full units w.
// Each suffix atom splits [0,9]^3 into at most eight constant boxes.
Matrix post(const Law &a, int f) {
  map<int, array<int64_t, 1331>> diff;

  for (auto &v : a) {
    auto [b, p, y] = unpack(v.key);
    int ub = b / 10 + f, up = p / 10 + f, uy = y / 10;
    int cut[3] = {10 - b % 10, 10 - p % 10, 10 - y % 10};
    for (int mask = 0; mask < 8; mask++) {
      int xb = mask & 1, xp = (mask >> 1) & 1, xy = mask >> 2;
      int l0 = xb ? cut[0] : 0, l1 = xp ? cut[1] : 0, l2 = xy ? cut[2] : 0;
      if (l0 == 10 || l1 == 10 || l2 == 10)
        continue;
      int h0 = xb ? 10 : cut[0], h1 = xp ? 10 : cut[1], h2 = xy ? 10 : cut[2];
      U w = {ub + xb, up + xp, uy + xy};
      assert(units.valid(w));
      auto &t = diff[units.index(w)];
      int64_t z = v.mass;
      t[l0 + 11 * l1 + 121 * l2] += z;
      t[h0 + 11 * l1 + 121 * l2] -= z;
      t[l0 + 11 * h1 + 121 * l2] -= z;
      t[h0 + 11 * h1 + 121 * l2] += z;
      t[l0 + 11 * l1 + 121 * h2] -= z;
      t[h0 + 11 * l1 + 121 * h2] += z;
      t[l0 + 11 * h1 + 121 * h2] += z;
      t[h0 + 11 * h1 + 121 * h2] -= z;
    }
  }
  Matrix B;
  for (auto &[w, t] : diff) {
    auto &r = B[w];
    for (int y = 0; y < 10; y++)
      for (int p = 0; p < 10; p++)
        for (int b = 1; b < 10; b++) {
          int j = b + 11 * p + 121 * y;
          t[j] += t[j - 1];
        }
    for (int y = 0; y < 10; y++)
      for (int p = 1; p < 10; p++)
        for (int b = 0; b < 10; b++) {
          int j = b + 11 * p + 121 * y;
          t[j] += t[j - 11];
        }
    for (int y = 0; y < 10; y++)
      for (int p = 0; p < 10; p++)
        for (int b = 0; b < 10; b++) {
          int j = b + 11 * p + 121 * y;
          if (y)
            t[j] += t[j - 121];
          assert(t[j] >= 0 && I(t[j]) <= 14 * S);
          r[b + 10 * p + 100 * y] = t[j];
        }
  }
  return B;
}
