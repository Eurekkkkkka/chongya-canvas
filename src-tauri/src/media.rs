//! 取回产物时去掉内嵌的工作流信息。
pub fn strip(ext: &str, d: Vec<u8>) -> Vec<u8> {
    match ext {
        "png" => png(&d).unwrap_or(d),
        "mp4" | "m4a" => mp4(d),
        "mp3" => mp3(d),
        "flac" => flac(d),
        "webp" => webp(&d).unwrap_or(d),
        _ => d,
    }
}
fn be(b: &[u8]) -> usize {
    b.iter().fold(0, |a, x| a << 8 | *x as usize)
}
fn png(d: &[u8]) -> Option<Vec<u8>> {
    let mut o = d.get(..8)?.to_vec();
    let mut p = 8;
    while p + 12 <= d.len() {
        let end = p.checked_add(be(&d[p..p + 4]))?.checked_add(12)?;
        let c = d.get(p..end)?;
        if !matches!(&c[4..8], b"tEXt" | b"zTXt" | b"iTXt" | b"eXIf") {
            o.extend_from_slice(c);
        }
        p = end;
    }
    Some(o)
}
/// moov 里的 udta/meta 改名为 free，长度不变，播放不受影响
fn mp4(mut d: Vec<u8>) -> Vec<u8> {
    fn walk(d: &mut [u8], from: usize, to: usize) {
        let mut p = from;
        while p + 8 <= to {
            let mut n = be(&d[p..p + 4]);
            let mut head = 8;
            if n == 1 && p + 16 <= to {
                n = be(&d[p + 8..p + 16]);
                head = 16;
            } else if n == 0 {
                n = to - p;
            }
            if n < head || n > to - p {
                return;
            }
            let ty: [u8; 4] = d[p + 4..p + 8].try_into().unwrap();
            match &ty {
                b"moov" | b"trak" => walk(d, p + head, p + n),
                b"udta" | b"meta" => {
                    d[p + 4..p + 8].copy_from_slice(b"free");
                    d[p + head..p + n].fill(0);
                }
                _ => {}
            }
            p += n;
        }
    }
    let n = d.len();
    walk(&mut d, 0, n);
    d
}
fn mp3(d: Vec<u8>) -> Vec<u8> {
    if d.len() > 10 && &d[..3] == b"ID3" {
        let n = d[6..10].iter().fold(0usize, |a, x| a << 7 | (*x & 0x7f) as usize) + 10;
        if n < d.len() {
            return d[n..].to_vec();
        }
    }
    d
}
fn flac(mut d: Vec<u8>) -> Vec<u8> {
    if d.get(..4) != Some(b"fLaC") {
        return d;
    }
    let mut p = 4;
    while p + 4 <= d.len() {
        let (last, ty, n) = (d[p] & 0x80, d[p] & 0x7f, be(&d[p + 1..p + 4]));
        if p + 4 + n > d.len() {
            break;
        }
        if ty == 4 {
            d[p] = last | 1; // 注释块改成填充块
            d[p + 4..p + 4 + n].fill(0);
        }
        if last != 0 {
            break;
        }
        p += 4 + n;
    }
    d
}
fn webp(d: &[u8]) -> Option<Vec<u8>> {
    if d.get(..4)? != b"RIFF" || d.get(8..12)? != b"WEBP" {
        return None;
    }
    let mut o = d[..12].to_vec();
    let mut p = 12;
    while p + 8 <= d.len() {
        let n = u32::from_le_bytes(d[p + 4..p + 8].try_into().ok()?) as usize;
        let end = p.checked_add(8 + n + (n & 1))?;
        let c = d.get(p..end.min(d.len()))?;
        if !matches!(&c[..4], b"EXIF" | b"XMP ") {
            let at = o.len();
            o.extend_from_slice(c);
            if &c[..4] == b"VP8X" && n > 0 {
                o[at + 8] &= !0x0c; // 清掉 EXIF/XMP 标记
            }
        }
        p = end;
    }
    let n = (o.len() - 8) as u32;
    o[4..8].copy_from_slice(&n.to_le_bytes());
    Some(o)
}

/// 把涂抹写进图片的透明通道：涂过的地方透明，颜色保持原样（ComfyUI 按 1-透明度 取蒙版）
pub fn with_mask(img: &[u8], mask: &[u8]) -> crate::Res<Vec<u8>> {
    use image::{imageops::FilterType, ImageDecoder, ImageFormat, ImageReader};
    use std::io::Cursor;
    let bad = |_| crate::err("MASK", "图片读不出来，换 PNG 或 JPG 再试");
    let mut d = ImageReader::new(Cursor::new(img)).with_guessed_format().map_err(|e| bad(e.into()))?.into_decoder().map_err(bad)?;
    let turn = d.orientation().map_err(bad)?; // 手机照片的方向，和画布上看到的一致
    let mut pic = image::DynamicImage::from_decoder(d).map_err(bad)?;
    pic.apply_orientation(turn);
    let mut pic = pic.to_rgba8();
    let m = image::load_from_memory(mask).map_err(bad)?.to_luma8();
    let m = image::imageops::resize(&m, pic.width(), pic.height(), FilterType::Triangle);
    if m.pixels().all(|p| p.0[0] < 128) {
        return Err(crate::err("MASK", "还没涂抹要处理的区域"));
    }
    for (p, q) in pic.pixels_mut().zip(m.pixels()) {
        p.0[3] = 255 - q.0[0];
    }
    let mut out = Cursor::new(vec![]);
    pic.write_to(&mut out, ImageFormat::Png).map_err(bad)?;
    Ok(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mask_goes_to_alpha_and_keeps_color() {
        let png = |i: image::DynamicImage| {
            let mut c = std::io::Cursor::new(vec![]);
            i.write_to(&mut c, image::ImageFormat::Png).unwrap();
            c.into_inner()
        };
        let pic = png(image::RgbImage::from_pixel(8, 4, image::Rgb([10, 200, 30])).into());
        let mut m = image::GrayImage::new(4, 2);
        assert!(with_mask(&pic, &png(m.clone().into())).is_err()); // 空蒙版
        for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            m.put_pixel(x, y, image::Luma([255]));
        }
        let o = image::load_from_memory(&with_mask(&pic, &png(m.into())).unwrap()).unwrap().to_rgba8();
        assert_eq!(o.dimensions(), (8, 4));
        assert_eq!(o.get_pixel(0, 0).0, [10, 200, 30, 0]);
        assert_eq!(o.get_pixel(7, 3).0, [10, 200, 30, 255]);
    }
    fn bx(t: &[u8], d: &[u8]) -> Vec<u8> {
        [&((d.len() + 8) as u32).to_be_bytes()[..], t, d].concat()
    }
    #[test]
    fn removes_embedded_workflow() {
        let chunk = |t: &[u8], d: &[u8]| [&(d.len() as u32).to_be_bytes()[..], t, d, &[0; 4]].concat();
        let p = [b"\x89PNG\r\n\x1a\n".to_vec(), chunk(b"IHDR", &[1; 13]), chunk(b"tEXt", b"prompt\0{class_type}"), chunk(b"IEND", b"")].concat();
        let o = strip("png", p);
        assert!(!String::from_utf8_lossy(&o).contains("class_type") && o.ends_with(&chunk(b"IEND", b"")));
        let m = [bx(b"ftyp", b"isom"), bx(b"moov", &[bx(b"mvhd", &[0; 4]), bx(b"udta", b"class_type")].concat()), bx(b"mdat", b"class_type in data")].concat();
        let o = strip("mp4", m.clone());
        assert_eq!(o.len(), m.len());
        assert_eq!(String::from_utf8_lossy(&o).matches("class_type").count(), 1); // 只剩画面数据里的
        let f = [b"fLaC".to_vec(), vec![0, 0, 0, 2, 9, 9], vec![0x84, 0, 0, 4], b"abcd".to_vec(), b"audio".to_vec()].concat();
        let o = strip("flac", f);
        assert!(!String::from_utf8_lossy(&o).contains("abcd") && o.ends_with(b"audio"));
        for e in ["png", "mp4", "mp3", "flac", "webp"] {
            assert_eq!(strip(e, b"\x00\x01short".to_vec()), b"\x00\x01short"); // 坏数据不崩
        }
    }
}
