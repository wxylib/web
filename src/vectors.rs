//! Vector components on a view: wxy-warp's [`Rotation`] for the currents
//! page. Components sampled at the cell centres of a grid (the page's arrow
//! lattice) are turned from their source frame to that grid's axes, the
//! same turn `wxy warp --frame` makes (design m39).

use wxy_warp::{GridSpec, Rotation, VectorFrame};

/// Turn `u`, `v` (row-major over a `ncol` by `nrow` grid with geotransform
/// `gt` in `dst_crs`) from `frame` (`east-north` or `grid`) components of
/// `src_crs` to the grid's axes. NaN cells stay NaN.
#[allow(clippy::too_many_arguments)]
pub fn turn_uv(
    src_crs: &str,
    frame: &str,
    dst_crs: &str,
    gt: &[f64],
    ncol: usize,
    nrow: usize,
    u: &mut [f64],
    v: &mut [f64],
) -> Result<(), String> {
    let frame = match frame {
        "east-north" => VectorFrame::EastNorth,
        "grid" => VectorFrame::Grid,
        o => return Err(format!("frame {o:?}: east-north or grid")),
    };
    let gt: [f64; 6] = gt
        .try_into()
        .map_err(|_| "a geotransform is six numbers".to_string())?;
    if u.len() != ncol * nrow || v.len() != ncol * nrow {
        return Err(format!(
            "{} and {} values on {ncol} x {nrow} cells",
            u.len(),
            v.len()
        ));
    }
    let dst = GridSpec {
        crs: dst_crs.to_string(),
        geotransform: gt,
        size: [ncol, nrow],
    };
    let r = Rotation::new(src_crs, frame, &dst, None).map_err(|e| e.to_string())?;
    r.apply_f64(u, v, None);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// East at longitude L points at map angle -L on EPSG:3031.
    #[test]
    fn east_on_south_polar_stereographic() {
        let (n, step) = (20usize, 4e5);
        let gt = [-4e6, step, 0.0, 4e6, 0.0, -step];
        let mut u = vec![1.0; n * n];
        let mut v = vec![0.0; n * n];
        turn_uv(
            "EPSG:4326",
            "east-north",
            "EPSG:3031",
            &gt,
            n,
            n,
            &mut u,
            &mut v,
        )
        .unwrap();
        for r in 0..n {
            for c in 0..n {
                let (x, y) = (
                    gt[0] + (c as f64 + 0.5) * step,
                    gt[3] - (r as f64 + 0.5) * step,
                );
                let want = -x.atan2(y);
                let got = v[r * n + c].atan2(u[r * n + c]);
                let d = (got - want + 3.0 * std::f64::consts::PI).rem_euclid(std::f64::consts::TAU)
                    - std::f64::consts::PI;
                assert!(d.abs() < 1e-6, "{r} {c}");
            }
        }
    }

    #[test]
    fn bad_frame_is_refused() {
        let mut u = vec![1.0];
        let mut v = vec![0.0];
        let gt = [0.0, 1.0, 0.0, 0.0, 0.0, -1.0];
        assert!(turn_uv("EPSG:4326", "north", "EPSG:3031", &gt, 1, 1, &mut u, &mut v).is_err());
    }
}
