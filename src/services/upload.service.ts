import { cloudinary } from '@/configs/cloudinary.config';
import { config } from '@/configs';
import { ApiError } from '@/utils/apiResponse';

export class UploadService {
  // Account deletion. Production only: photo names are built from the user id,
  // so in a dev database copied from production this would delete a real
  // person's photo.
  static async deleteUserPhotos(userId: string): Promise<void> {
    if (config.env !== 'production') return;
    for (const publicId of [`serwise/avatars/user_${userId}`, `serwise/providers/provider_${userId}`]) {
      // `invalidate` also clears the copies on the image servers. A photo that
      // never existed answers "not found", which is fine.
      await cloudinary.uploader.destroy(publicId, { invalidate: true });
    }
  }

  static async uploadAvatar(base64: string, mimeType: string, userId: string): Promise<string> {
    const dataUri = `data:${mimeType};base64,${base64}`;

    const result = await cloudinary.uploader.upload(dataUri, {
      folder: 'serwise/avatars',
      public_id: `user_${userId}`,
      overwrite: true,
      transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face' }],
    });

    if (!result.secure_url) {
      throw new ApiError(500, 'Failed to upload image');
    }

    return result.secure_url;
  }

  static async uploadProviderImage(base64: string, mimeType: string, providerId: string): Promise<string> {
    const dataUri = `data:${mimeType};base64,${base64}`;

    const result = await cloudinary.uploader.upload(dataUri, {
      folder: 'serwise/providers',
      public_id: `provider_${providerId}`,
      overwrite: true,
      transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face' }],
    });

    if (!result.secure_url) {
      throw new ApiError(500, 'Failed to upload image');
    }

    return result.secure_url;
  }
}
