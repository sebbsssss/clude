//! Attachments: pictures, PDFs and texts. Anthropic keeps them for as long as the chat exists, so that
//! they do not have to be sent again with every message. We keep a small picture to show.

use anthropic::{
    ApiErrorKind, Upload,
    types::beta::messages::{
        BetaBase64ImageSourceMediaType, BetaContentBlockParam, BetaImageBlockParam, BetaMessageParam, BetaRequestDocumentBlock,
        MessageCountTokensParams,
    },
};
use axum::http::StatusCode;
use bytes::Bytes;
use uuid::Uuid;

use super::{Chat, File, FileKind, kind_of};
use crate::{
    error::{ApiError, Result},
    models,
};

/// About 300 pages. A chat with more than that would cost too much with every message.
const MAX_TOKENS: i64 = 150_000;
const MAX_TEXT: usize = 400_000;
const MAX_PREVIEW: usize = 200_000;
const PER_DAY: i32 = 100;

/// What it is, by its first bytes. The name can say anything.
pub fn look(bytes: &[u8]) -> Option<(FileKind, &'static str)> {
    match bytes {
        [0xFF, 0xD8, 0xFF, ..] => Some((FileKind::Image, "image/jpeg")),
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1A, b'\n', ..] => Some((FileKind::Image, "image/png")),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some((FileKind::Image, "image/gif")),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some((FileKind::Image, "image/webp")),
        [b'%', b'P', b'D', b'F', b'-', ..] => Some((FileKind::Pdf, "application/pdf")),
        _ => std::str::from_utf8(bytes)
            .is_ok_and(|text| !text.trim().is_empty() && !text.contains('\0'))
            .then_some((FileKind::Text, "text/plain")),
    }
}

fn refused(status: StatusCode, code: &'static str, message: impl Into<std::borrow::Cow<'static, str>>) -> ApiError {
    ApiError::new(status, code, message)
}

impl Chat {
    /// Look at a file, hand it to Anthropic and remember it. It belongs to no message yet.
    pub async fn attach(&self, account: Uuid, name: &str, bytes: Bytes) -> Result<File> {
        let Some((kind, media_type)) = look(&bytes) else {
            return Err(refused(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_file",
                "Clude can read pictures (JPEG, PNG, GIF, WebP), PDFs and text files. Save other documents as a PDF first",
            ));
        };
        let too_long = || {
            let message = "This file is too long for a chat. Attach only the part that matters, or split it";
            refused(StatusCode::UNPROCESSABLE_ENTITY, "file_too_long", message)
        };
        if kind == FileKind::Text && bytes.len() > MAX_TEXT {
            return Err(too_long());
        }
        if !self.store.count_file(account, PER_DAY).await? {
            return Err(ApiError::too_many(format!("{PER_DAY} files a day are the most you can attach")).retry_after(3_600));
        }

        // Counting also shows whether the model can read it at all.
        let upload = Upload::from_bytes(
            bytes.clone(),
            format!("attachment.{}", media_type.rsplit('/').next().unwrap_or("bin").replace("plain", "txt")),
        )
        .content_type(media_type);
        let (counted, uploaded) = tokio::join!(self.count(kind, media_type, &bytes), async { self.claude.files().upload(upload).await });
        let checked = match counted {
            Ok(tokens) if tokens > MAX_TOKENS => Err(too_long()),
            other => other,
        };
        let uploaded = uploaded.map(|file| file.id).map_err(|error| {
            tracing::warn!(%error, "a file could not be uploaded");
            ApiError::unavailable("The file could not be stored. Try again in a moment")
        });
        match (checked, uploaded) {
            (Ok(tokens), Ok(id)) => {
                let (size, tokens) = (bytes.len() as i32, tokens.clamp(1, MAX_TOKENS) as i32);
                let added = self.store.add_file(account, &id, name, kind, size, tokens).await;
                if added.is_err() {
                    // Nobody would know of it any more.
                    self.store.delete_later(&id).await?;
                }
                Ok(added?)
            }
            (Err(error), Ok(id)) => {
                self.store.delete_later(&id).await?;
                Err(error)
            }
            (_, Err(error)) => Err(error),
        }
    }

    async fn count(&self, kind: FileKind, media_type: &str, bytes: &Bytes) -> Result<i64> {
        let block: BetaContentBlockParam = match kind {
            FileKind::Image => {
                let media_type = BetaBase64ImageSourceMediaType::try_from(media_type).map_err(|_| ApiError::internal())?;
                BetaImageBlockParam::from_bytes(bytes, media_type).into()
            }
            FileKind::Pdf => BetaRequestDocumentBlock::from_pdf_bytes(bytes).into(),
            FileKind::Text => BetaRequestDocumentBlock::from_text(String::from_utf8_lossy(bytes)).into(),
        };
        let params = MessageCountTokensParams::builder().model(models::CHAT[0].id).messages([BetaMessageParam::user([block])]).build();
        match self.claude.beta().messages().count_tokens(params).await {
            Ok(count) => Ok(count.input_tokens),
            Err(error) => {
                tracing::warn!(%error, "a file could not be counted");
                Err(match kind_of(&error) {
                    Some(ApiErrorKind::BadRequest | ApiErrorKind::UnprocessableEntity | ApiErrorKind::ContentTooLarge) => refused(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "unreadable_file",
                        "This file cannot be read. It may be damaged, too large or protected with a password",
                    ),
                    _ => ApiError::unavailable("The file could not be checked. Try again in a moment"),
                })
            }
        }
    }

    /// The browser makes the small picture, because it has the large one open anyway.
    pub async fn set_preview(&self, account: Uuid, file: Uuid, picture: Bytes) -> Result<bool> {
        if picture.len() > MAX_PREVIEW || !matches!(look(&picture), Some((FileKind::Image, _))) {
            return Err(ApiError::refused("A preview has to be a picture of at most 200 KB"));
        }
        Ok(self.store.set_preview(account, file, picture.into()).await?)
    }

    /// At the provider. A file that is not there any more is fine too.
    pub async fn delete_file(&self, provider_id: &str) -> bool {
        match self.claude.files().delete(provider_id).await {
            Ok(_) => true,
            Err(error) if kind_of(&error) == Some(ApiErrorKind::NotFound) => true,
            Err(error) => {
                tracing::warn!(%error, "a file could not be deleted");
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_known_by_their_first_bytes() {
        let kind = |bytes: &[u8]| look(bytes).map(|(_, media_type)| media_type);
        assert_eq!(kind(b"\xFF\xD8\xFF\xE0 JFIF"), Some("image/jpeg"));
        assert_eq!(kind(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(kind(b"RIFF\x10\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(kind(b"GIF89a.."), Some("image/gif"));
        assert_eq!(kind(b"%PDF-1.7"), Some("application/pdf"));
        assert_eq!(kind("Grüße aus Köln".as_bytes()), Some("text/plain"));
        assert_eq!(kind("<svg onload=alert(1)>".as_bytes()), Some("text/plain"));
        for wrong in [&b"PK\x03\x04\x14\0\0\0"[..], b"\xFF\xFEa\0b\0", b"", b"  \n", b"MZ\x90\0"] {
            assert_eq!(kind(wrong), None);
        }
    }
}
