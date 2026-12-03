use crate::Units;

pub(super) const DATA:&[u8]=include_bytes!("horizon_boundary.bin");

pub(super) enum Entry { Sure, Cell(f64,Option<usize>) }

fn word(pos:usize)->usize {
    u32::from_le_bytes(DATA[pos..pos+4].try_into().unwrap()) as usize
}

pub(super) fn get(s:usize,[b,p,y]:Units)->Option<Entry> {
    let pos=word(4*s);
    if pos==0 {return None;}
    let (np,ny)=(word(pos),word(pos+4));
    if p>=np || y>=ny {return Some(Entry::Sure);}
    let offsets=pos+12;
    let row=offsets+4*(p*ny+y);
    let lo=word(row);
    if b>=word(row+4)-lo {return Some(Entry::Sure);}
    let values=offsets+4*(np*ny+1);
    let i=lo+b;
    let at=values+8*i;
    let v=f64::from_le_bytes(DATA[at..at+8].try_into().unwrap());
    let bits=DATA[values+8*word(pos+8)+i/4];
    Some(Entry::Cell(v,usize::from((bits>>(2*(i%4)))&3).checked_sub(1)))
}
