export class SliceError extends Error {
  constructor(message, options = {}, details) {
    super(message);
    this.name = 'SliceError';

    let code = 'SLICE_ERROR';
    let resolvedDetails = details;

    if (typeof options === 'string') {
      code = options;
    } else if (options && typeof options === 'object') {
      if (typeof options.code === 'string' && options.code.length > 0) {
        code = options.code;
      }
      if (details === undefined && 'details' in options) {
        resolvedDetails = options.details;
      }
    }

    this.code = code;
    this.details = resolvedDetails;
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, SliceError);
    }
  }
}
