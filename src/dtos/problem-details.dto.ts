export class ProblemDetailsDto {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly instance: string;
  readonly requestId: string;
  readonly details?: Record<string, unknown>;

  constructor(params: {
    type: string;
    title: string;
    status: number;
    code: string;
    detail: string;
    instance: string;
    requestId: string;
    details?: Record<string, unknown>;
  }) {
    this.type = params.type;
    this.title = params.title;
    this.status = params.status;
    this.code = params.code;
    this.detail = params.detail;
    this.instance = params.instance;
    this.requestId = params.requestId;

    if (params.details !== undefined && Object.keys(params.details).length > 0) {
      this.details = params.details;
    }
  }
}
