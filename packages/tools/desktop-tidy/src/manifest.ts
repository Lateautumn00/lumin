/**
 * @file 工具清单（AGENTS §7：新增工具 = 新包 + 清单 1 行）
 * @author cuilanchao
 * @date 2026-12-04
 * @description 桌面整理工具 manifest（plan Q87/M88：按类型/日期/自定义规则把桌面根目录
 *              散落文件归类到子文件夹，仅移动不删除）；icon 'layout-grid' 需在壳
 *              AppSidebar iconMap 注册
 */
import { defineManifest } from '@lumin/plugin-api'

/** 工具清单：id 与 settings 命名空间 `tools.desktop-tidy.*` 对应 */
export const manifest = defineManifest({
  id: 'desktop-tidy',
  name: '桌面整理',
  description:
    '按类型/日期/自定义规则把桌面根目录散落文件一键归类到子文件夹，预览确认后执行，可撤销，仅移动不删除',
  icon: 'layout-grid',
  category: 'file',
  order: 65,
  version: '0.1.0'
})
