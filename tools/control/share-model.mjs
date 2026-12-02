export const shareApprovalAssignee = 'acp:share-verify';
export const shareApprovalPrompt = {
  owner: '帮我记录工作室自己的排期，写入前需要确认',
  guest: '帮我把展会物料的印刷排期往后挪两天',
};
export const shareApprovalTitle = {
  owner: '确认工作室排期',
  guest: '修改共享日历「展会排期」',
};
export const shareApprovalResult = '已批准并写入产物';
export const shareReadWork = {
  title: '汇总展会登记', goal: '汇总展会登记并核对三条合成记录', criteria: ['登记总数为三条'],
  progress: '已核对前两条登记', report: '三条合成登记均已核对', result: '展会登记已完成，共三条',
};

export function shareApprovalPlan(prompt) {
  const owner = prompt.lastIndexOf(shareApprovalPrompt.owner);
  const guest = prompt.lastIndexOf(shareApprovalPrompt.guest);
  if (owner < 0 && guest < 0) return;
  const role = owner > guest ? 'owner' : 'guest';
  return {
    title: shareApprovalTitle[role], goal: 'NEED_PERMISSION ' + shareApprovalTitle[role],
    criteria: ['批准后记录合成排期'], reply: '要改排期，需要先确认。', assignee: shareApprovalAssignee,
  };
}
