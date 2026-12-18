import multer from 'multer';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import 'dotenv/config';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export const IMAGE_FOLDERS = {
  prescription: 'pharmadcr/prescriptions',
  gift: 'pharmadcr/gifts',
  nameplate: 'pharmadcr/nameplates',
  visiting_card: 'pharmadcr/visiting_cards',
};

// Store uploaded file temporarily in memory buffer (max 5MB, JPG/PNG/WEBP only)
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedExt = /^\.(jpeg|jpg|png|webp)$/;
    const allowedMime = /^image\/(jpeg|jpg|png|webp)$/;
    const isExtValid = allowedExt.test(path.extname(file.originalname).toLowerCase());
    const isMimeValid = allowedMime.test(file.mimetype.toLowerCase());
    if (isExtValid && isMimeValid) {
      cb(null, true);
    } else {
      const err = new Error('Only JPG, PNG, or WEBP images are allowed');
      err.statusCode = 400;
      cb(err);
    }
  },
});

// Stream an in-memory image buffer directly to Cloudinary
export function uploadToCloudinary(fileBuffer, folderName = 'pharmadcr/prescriptions') {
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new Error('Cloudinary storage is not configured');
  }

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: folderName,
        resource_type: 'image',
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    stream.end(fileBuffer);
  });
}

// Resolve a photo URL from either an uploaded Multer file or a body URL string
export async function resolvePhotoUrl(file, bodyUrl, folderKey) {
  if (file && file.buffer) {
    const folder = IMAGE_FOLDERS[folderKey] || 'pharmadcr/uploads';
    const result = await uploadToCloudinary(file.buffer, folder);
    return result.secure_url;
  }
  if (typeof bodyUrl === 'string' && bodyUrl.trim().length > 0) {
    return bodyUrl.trim();
  }
  return null;
}
