import type { Locale } from './locale.ts';

export const creationFailure = {
  'zh-CN': {
    template: '无法打开模板。请重试或选择其他模板。',
    analysis: '无法生成改编建议。请稍后重试。',
    details: '错误详情',
  },
  'en-US': {
    template: 'Could not open this template. Try again or choose another template.',
    analysis: 'Could not generate adaptation ideas. Please try again later.',
    details: 'Error details',
  },
  'ja-JP': {
    template: 'テンプレートを開けませんでした。再試行するか、別のテンプレートを選んでください。',
    analysis: '脚色案を生成できませんでした。しばらくしてからもう一度お試しください。',
    details: 'エラーの詳細',
  },
  'ko-KR': {
    template: '템플릿을 열지 못했습니다. 다시 시도하거나 다른 템플릿을 선택해 주세요.',
    analysis: '각색 아이디어를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.',
    details: '오류 세부 정보',
  },
} satisfies Record<Locale, Record<'template' | 'analysis' | 'details', string>>;
