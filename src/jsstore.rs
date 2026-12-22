//! A zarrs store whose keys are answered by JavaScript: an object with
//! `get(key)` that resolves to the key's bytes (a `Uint8Array`) or to
//! `null` for a key that is not there. The page builds such an object
//! over a virtual store (Icechunk, Kerchunk Parquet, a byterefs table),
//! so zarrs reads and decodes chunks whose bytes sit in other files
//! without knowing how they were found. A partial read is a slice of
//! the whole value (virtual chunks are read whole). Requests and bytes
//! received are counted for the page.

use std::cell::Cell;

use futures_util::stream::{self, StreamExt};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use zarrs_storage::byte_range::ByteRangeIterator;
use zarrs_storage::{
    AsyncMaybeBytesIterator, AsyncReadableStorageTraits, Bytes, MaybeBytes, StorageError, StoreKey,
};

/// Add wxy-predictor's `HorizontalDeltaCodec` (TIFF predictor 2) to the
/// zarrs codec registry, once. The crate registers it with `inventory`,
/// whose static registration does not reach the wasm build, so it is
/// registered here at runtime.
pub fn register_predictor() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        use zarrs_codec::CodecTraitsV3;
        zarrs_codec::register_codec_v3(zarrs_codec::CodecRuntimePluginV3::new(
            |name: &str| name == "HorizontalDeltaCodec" || name == "tiff.horizontal_delta",
            wxy_predictor::HorizontalDeltaCodec::create,
        ));
    });
}

#[derive(Debug)]
pub struct JsStore {
    obj: JsValue,
    get: js_sys::Function,
    /// Keys read and bytes received.
    stats: Cell<(u64, u64)>,
}

impl JsStore {
    /// `obj` must have a `get(key)` method.
    pub fn new(obj: JsValue) -> Result<Self, String> {
        let get = js_sys::Reflect::get(&obj, &"get".into())
            .ok()
            .and_then(|f| f.dyn_into::<js_sys::Function>().ok())
            .ok_or("the store has no get(key) method")?;
        Ok(Self {
            obj,
            get,
            stats: Cell::new((0, 0)),
        })
    }

    pub fn stats(&self) -> (u64, u64) {
        self.stats.get()
    }

    async fn read(&self, key: &StoreKey) -> Result<MaybeBytes, String> {
        let msg = |e: JsValue| match e.dyn_ref::<js_sys::Error>() {
            Some(err) => format!("{} ({})", String::from(err.message()), key.as_str()),
            None => e.as_string().unwrap_or_else(|| format!("{e:?}")),
        };
        let promise = self
            .get
            .call1(&self.obj, &JsValue::from_str(key.as_str()))
            .map_err(msg)?;
        let value = JsFuture::from(js_sys::Promise::resolve(&promise))
            .await
            .map_err(msg)?;
        if value.is_null() || value.is_undefined() {
            return Ok(None);
        }
        let bytes = value
            .dyn_into::<js_sys::Uint8Array>()
            .map_err(|_| format!("get({}) did not give a Uint8Array", key.as_str()))?
            .to_vec();
        let (n, b) = self.stats.get();
        self.stats.set((n + 1, b + bytes.len() as u64));
        Ok(Some(Bytes::from(bytes)))
    }
}

#[async_trait::async_trait(?Send)]
impl AsyncReadableStorageTraits for JsStore {
    async fn get(&self, key: &StoreKey) -> Result<MaybeBytes, StorageError> {
        self.read(key).await.map_err(StorageError::Other)
    }

    async fn get_partial_many<'a>(
        &'a self,
        key: &StoreKey,
        byte_ranges: ByteRangeIterator<'a>,
    ) -> Result<AsyncMaybeBytesIterator<'a>, StorageError> {
        let Some(all) = self.read(key).await.map_err(StorageError::Other)? else {
            return Ok(None);
        };
        let len = all.len() as u64;
        let mut out = Vec::new();
        for r in byte_ranges {
            let (lo, hi) = (r.start(len), r.end(len));
            if hi > len || lo > hi {
                return Err(StorageError::Other(format!(
                    "bytes {lo}..{hi} of a {len} byte value ({})",
                    key.as_str()
                )));
            }
            out.push(Ok(all.slice(lo as usize..hi as usize)));
        }
        Ok(Some(stream::iter(out).boxed()))
    }

    async fn size_key(&self, key: &StoreKey) -> Result<Option<u64>, StorageError> {
        Ok(self
            .read(key)
            .await
            .map_err(StorageError::Other)?
            .map(|b| b.len() as u64))
    }

    fn supports_get_partial(&self) -> bool {
        false
    }
}
