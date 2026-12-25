export class RewardRejected extends Error {
  constructor(reason: string) {
    super(`reward rejected — ${reason}`)
    this.name = "RewardRejected"
  }
}

export class DuplicateGrant extends Error {
  readonly idempotency_key: string
  constructor(idempotency_key: string) {
    super(`a grant already exists for idempotency key ${idempotency_key}`)
    this.name = "DuplicateGrant"
    this.idempotency_key = idempotency_key
  }
}
