//! Canonical 601-state collection-item DAG shared by the Rust 3-axis policy modules.
use crate::{Edge, Units, TERMINAL};

pub(crate) const KIT_EXP: [usize; 3] = [200, 500, 1000];
pub(crate) const GREAT: [[[usize; 15]; 3]; 2] = [
    [
        [176, 208, 240, 272, 400, 160, 192, 224, 272, 400, 144, 176, 224, 272, 400],
        [550, 650, 750, 850, 1000, 500, 600, 700, 850, 1000, 450, 550, 700, 850, 1000],
        [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
    ],
    [
        [36, 59, 78, 113, 150, 22, 33, 49, 76, 125, 12, 22, 31, 47, 100],
        [110, 198, 287, 413, 550, 80, 120, 180, 280, 500, 54, 99, 144, 216, 450],
        [250, 400, 550, 750, 1000, 200, 300, 450, 700, 1000, 150, 275, 400, 600, 1000],
    ],
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DecodedState {
    pub(crate) grade: u8,
    pub(crate) level: usize,
    pub(crate) exp: usize,
}

#[inline]
pub(crate) fn encode(sr: bool, level: usize, exp: usize) -> usize {
    if level == 15 {
        return if sr { TERMINAL } else { 300 };
    }
    if !sr {
        level * 10 + exp / 100
    } else {
        150 + level * 30 + exp / 100
    }
}

#[inline]
pub(crate) fn decode(sid: usize) -> DecodedState {
    if sid == TERMINAL {
        return DecodedState { grade: 1, level: 15, exp: 0 };
    }
    if sid < 150 {
        DecodedState { grade: 0, level: sid / 10, exp: (sid % 10) * 100 }
    } else {
        let s = sid - 150;
        DecodedState { grade: 1, level: s / 30, exp: (s % 30) * 100 }
    }
}

#[inline]
pub(crate) fn required_exp(grade: u8) -> usize {
    if grade == 1 { 3000 } else { 1000 }
}

#[inline]
pub(crate) fn next_boundary(level: usize) -> usize {
    ((level / 5) + 1) * 5
}

#[inline]
pub(crate) fn normal_boundary_waste(sid: usize, kit: usize) -> usize {
    if sid >= TERMINAL {
        return 0;
    }
    let st = decode(sid);
    let needed = (next_boundary(st.level) - st.level) * required_exp(st.grade) - st.exp;
    KIT_EXP[kit].saturating_sub(needed)
}

#[inline]
pub(crate) fn legal_batch_max(sid: usize, raw_stock: Units, kit: usize) -> usize {
    if sid >= TERMINAL {
        return 0;
    }
    let st = decode(sid);
    let needed = required_exp(st.grade) - st.exp;
    let max_by_exp = needed.div_ceil(KIT_EXP[kit]);
    (raw_stock[kit] / 10).min(max_by_exp)
}

#[inline]
pub(crate) fn min_positive_uses(sid: usize) -> usize {
    if sid >= TERMINAL {
        return 0;
    }
    let st = decode(sid);
    (15 - st.level).div_ceil(5) + if st.grade == 0 { 2 } else { 0 }
}

pub(crate) fn canonical_edges() -> Vec<[Edge; 3]> {
    let mut graph = Vec::with_capacity(TERMINAL + 1);
    for s in 0..TERMINAL {
        let st = decode(s);
        let sr = st.grade == 1;
        let great = encode(sr, next_boundary(st.level), 0);
        let req = required_exp(st.grade);
        let edges = std::array::from_fn(|k| {
            let mut e = st.exp + KIT_EXP[k];
            let mut l = st.level;
            while e >= req && l < 15 {
                e -= req;
                l += 1;
                if l % 5 == 0 {
                    e = 0;
                    break;
                }
            }
            let p = GREAT[st.grade as usize][k][st.level];
            [p, great, encode(sr, l, e)]
        });
        graph.push(edges);
    }
    graph.push([[0, TERMINAL, TERMINAL]; 3]);
    graph
}

pub(crate) fn canonical_caps(edges: &[[Edge; 3]]) -> Vec<Units> {
    let mut caps = vec![[0usize; 3]; TERMINAL + 1];
    for s in (0..TERMINAL).rev() {
        let mut c = [0usize; 3];
        for k in 0..3 {
            let [p, g, n] = edges[s][k];
            for &(mass, target) in &[(p, g), (1000 - p, n)] {
                if mass == 0 {
                    continue;
                }
                for j in 0..3 {
                    c[j] = c[j].max(caps[target][j] + usize::from(k == j));
                }
            }
        }
        caps[s] = c;
    }
    caps
}

#[inline]
pub(crate) fn cap_units(caps: &[Units], sid: usize, raw_stock: Units) -> Units {
    std::array::from_fn(|k| caps[sid][k].min(raw_stock[k] / 10))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_graph_matches_dag_invariants() {
        let edges = canonical_edges();
        let caps = canonical_caps(&edges);
        assert_eq!(edges.len(), 601);
        assert_eq!(encode(false, 15, 0), 300);
        assert_eq!(encode(true, 5, 0), 300);
        assert_eq!(encode(true, 15, 0), TERMINAL);
        assert_eq!(legal_batch_max(encode(true, 14, 0), [150, 0, 0], 0), 15);
        assert_eq!(legal_batch_max(encode(true, 14, 2900), [0, 0, 10], 2), 1);
        assert_eq!(normal_boundary_waste(encode(true, 4, 2900), 1), 400);
        assert_eq!(normal_boundary_waste(encode(true, 4, 2900), 2), 900);
        for s in 0..TERMINAL {
            for k in 0..3 {
                let [p, g, n] = edges[s][k];
                assert!(p > 0 && p <= 1000);
                assert!(g > s && g <= TERMINAL);
                assert!(n > s && n <= TERMINAL);
            }
        }
        assert_eq!(caps[TERMINAL], [0, 0, 0]);
        assert!(caps[0][0] > 0);
    }
}
