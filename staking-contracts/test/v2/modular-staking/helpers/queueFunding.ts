/** Test helper: the queue is funded through receiveFunding (allowlisted funder), then finalized with no value. */
export async function finalizeFunded(queue: any, gov: any, lastId: bigint | number, value: bigint) {
  await queue.connect(gov).setFunder(gov.address, true);
  if (value > 0n) await queue.connect(gov).receiveFunding({value});
  return queue.connect(gov).finalize(lastId);
}
