export const hasRequirement = goal => !!goal?.objective?.trim() && goal.objective.trim() !== '待补充总目标说明';
