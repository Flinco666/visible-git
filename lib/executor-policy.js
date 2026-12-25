// DSH checks guards after admission, including tools loaded after activation.
const allowed = new Set(['read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
  'todo_write', 'pwsh', 'bash', 'str_replace_editor']);

export function executorGuard(children) {
  return ({ agent, name }) => {
    if (children.has(agent?.id) && !allowed.has(name)) {
      return '路线图执行器仅允许本地开发工具。不要借用其他工具或账户，请在阶段回执中报告限制。';
    }
  };
}
