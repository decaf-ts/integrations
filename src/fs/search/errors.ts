import { InternalError } from "@decaf-ts/db-decorators";

export type SearchErrorCode =
  | "SEARCH_INVALID_ARGS"
  | "SEARCH_INVALID_PATTERN"
  | "SEARCH_FAILED"
  | "SEARCH_OUTPUT_OVERFLOW"
  | "SEARCH_ABORTED"
  | "SEARCH_TIMEOUT"
  | "SEARCH_BINARY_MISSING";

export class SearchError extends InternalError {
  readonly searchCode: SearchErrorCode;

  constructor(
    msg: string | Error | unknown,
    searchCode: SearchErrorCode,
    name = "SearchError",
    code = 500
  ) {
    super(msg, name, code);
    this.name = name;
    this.searchCode = searchCode;
  }
}

export class SearchValidationError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_INVALID_ARGS", "SearchValidationError", 400);
  }
}

export class SearchInvalidPatternError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_INVALID_PATTERN", "SearchInvalidPatternError", 400);
  }
}

export class SearchExecutionError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_FAILED", "SearchExecutionError", 500);
  }
}

export class SearchOutputOverflowError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_OUTPUT_OVERFLOW", "SearchOutputOverflowError", 413);
  }
}

export class SearchAbortedError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_ABORTED", "SearchAbortedError", 499);
  }
}

export class SearchTimeoutError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_TIMEOUT", "SearchTimeoutError", 504);
  }
}

export class SearchBinaryMissingError extends SearchError {
  constructor(msg: string | Error | unknown) {
    super(msg, "SEARCH_BINARY_MISSING", "SearchBinaryMissingError", 500);
  }
}
