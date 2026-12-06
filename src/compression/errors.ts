import { BadRequestError } from "@decaf-ts/db-decorators";

export type CompressionErrorCode =
  | "COMPRESSION_FORMAT_UNSUPPORTED"
  | "COMPRESSION_INPUT_INVALID"
  | "COMPRESSION_ARCHIVE_INVALID"
  | "COMPRESSION_ENTRY_UNSAFE";

export class CompressionError extends BadRequestError {
  readonly reason: CompressionErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    reason: CompressionErrorCode,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "CompressionError";
    this.reason = reason;
    this.details = details;
  }
}

export function compressionError(
  message: string,
  reason: CompressionErrorCode,
  details?: Record<string, unknown>
): CompressionError {
  return new CompressionError(message, reason, details);
}
