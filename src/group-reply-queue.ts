type ReplyJob = {
  groupId: string;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

const maxActiveGroups = 4;
const maxJobsPerGroup = 4;
const maxJobs = 32;

export class GroupReplyQueue {
  private readonly activeGroups = new Set<string>();
  private readonly waiting: ReplyJob[] = [];

  enqueue(groupId: string, run: () => Promise<void>): Promise<void> | undefined {
    if (this.waiting.length + this.activeGroups.size >= maxJobs) return;
    const groupJobs = this.waiting.filter(job => job.groupId === groupId).length;
    if (groupJobs + Number(this.activeGroups.has(groupId)) >= maxJobsPerGroup) return;

    return new Promise<void>((resolve, reject) => {
      this.waiting.push({groupId, run, resolve, reject});
      this.startReadyJobs();
    });
  }

  private startReadyJobs() {
    while (this.activeGroups.size < maxActiveGroups) {
      const index = this.waiting.findIndex(job => !this.activeGroups.has(job.groupId));
      if (index === -1) return;
      const [job] = this.waiting.splice(index, 1);
      this.activeGroups.add(job.groupId);
      void this.run(job);
    }
  }

  private async run(job: ReplyJob) {
    try {
      // Defer execution until the caller has recorded the accepted trigger.
      await Promise.resolve().then(job.run);
      job.resolve();
    } catch (error) {
      job.reject(error);
    } finally {
      this.activeGroups.delete(job.groupId);
      this.startReadyJobs();
    }
  }
}
