/** Every limit on images is here. */

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024
/** Longest side. Beyond this, graphics hardware commonly cannot draw the image whole. */
export const IMAGE_MAX_SIDE = 16_384
/** An open image takes 4 bytes per pixel whatever its file size: this is 200 MB. Lets 48 MP phone photos in. */
export const IMAGE_MAX_PIXELS = 50_000_000
/** Widest an image can be asked to be shown (`#w=`), in CSS pixels. */
export const REFERENCE_MAX_WIDTH = 4096
export const ORIGINAL_NAME_MAX_LENGTH = 255
