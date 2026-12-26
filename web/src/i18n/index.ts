import { creationFailure } from './creation-failure.ts';
// The eager error formatter uses local-video-errors. Keep this lazy dictionary independent.
import videoWarning from '../../../shared/local-video-warning.json' with { type: 'json' };
import { projectListCopy } from './project-list.ts';
import { scriptShots } from './script-shots.ts';
import { mediaRetryCopy } from './media-retry.ts';
import { scultaSetup } from './sculta-setup.ts';
import referenceLinkCopy from '../../../shared/reference-link-copy.json' with { type: 'json' };
import { transcriptionEn, transcriptionZh, transcriptionJa, transcriptionKo } from './file-transcription.ts';
import { jaStageActors, koStageActors } from './stage3d.ts';
import { en as enBase } from './en.ts';
import { zh as zhBase } from './zh.ts';
import { enCanvasDraft, zhCanvasDraft } from './canvas-draft.ts';
import { openskydiveJa, voiceCompanionKo, voiceCompanionJa, openskydiveKo } from './openskydive.ts';
import {
  enSeedanceBanner,
  jaSeedanceBanner,
  koSeedanceBanner,
  zhSeedanceBanner,
} from './seedance-banner.ts';
import type { Locale } from './locale.ts';
export type { Locale } from './locale.ts';

const en = { creationFailure: creationFailure['en-US'], missingVideoNodes: 'Connected · Missing video nodes', videoNodeHelp: videoWarning['en-US'], projectList: projectListCopy['en-US'], mediaRetry: mediaRetryCopy['en-US'], fileSeparator: ', ', skillCatalog: { overwrite: 'Overwrite and update', warning: 'OpenTV will back up the current folder first. Updating replaces all files in the active folder and discards your local edits.', keep: 'Keep local version', backup: 'Backup saved to', local: 'Chat uses your installed copy, including local edits. The files below preview the catalog version.', community: 'Community', install: 'Install', offline: 'Included with OpenTV. You can review and install this skill offline.', preserved: 'An update is available. Your local changes have been preserved.', available: 'Update available' }, ...enBase, fileTranscription: transcriptionEn, canvasDraft: enCanvasDraft, seedanceBanner: enSeedanceBanner };
const zh = { creationFailure: creationFailure['zh-CN'], missingVideoNodes: '已连接 · 缺少视频节点', videoNodeHelp: videoWarning['zh-CN'], projectList: projectListCopy['zh-CN'], mediaRetry: mediaRetryCopy['zh-CN'], fileSeparator: '、', skillCatalog: { overwrite: '覆盖并更新', warning: 'OpenTV 会先备份当前目录，再替换其中的全部文件。更新后，使用中的版本将丢失本地修改。', keep: '保留本机版本', backup: '备份已保存至', local: '对话使用本机安装的版本，包含你的修改。下方预览的是目录中的版本。', community: '社区投稿', install: '安装', offline: '内容随 OpenTV 提供，离线也可查看和安装。', preserved: '有新版本，已保留你的本地修改。', available: '有新版本' }, ...zhBase, fileTranscription: transcriptionZh, canvasDraft: zhCanvasDraft, seedanceBanner: zhSeedanceBanner };
export type TranslationDict = typeof zh;

const jaNavigation = {
  cloudBalanceLabel: 'クラウド残高', apiBalanceLabel: 'API 残高',
  home: 'ホーム', projects: 'プロジェクト', assets: '素材', plugins: 'プラグイン',
  community: 'コミュニティ', academy: 'アカデミー', featured: 'おすすめ', challenge: 'クリエイターチャレンジ',
  language: '言語', feedback: 'フィードバック', settings: '設定', signIn: 'OpenDesign でログイン',
  signOut: 'ログアウト', byokMode: 'ローカル API キー', help: 'ヘルプ', shortcuts: 'ショートカット',
  darkMode: 'ダークモード', lightMode: 'ライトモード', newProject: '新規プロジェクト', projectSwitcher: 'プロジェクトを切り替える',
} satisfies Partial<Record<keyof typeof en.app, string>>;
const koNavigation = {
  cloudBalanceLabel: '클라우드 잔액', apiBalanceLabel: 'API 잔액',
  home: '홈', projects: '프로젝트', assets: '에셋', plugins: '플러그인',
  community: '커뮤니티', academy: '아카데미', featured: '추천', challenge: '크리에이터 챌린지',
  language: '언어', feedback: '피드백', settings: '설정', signIn: 'OpenDesign으로 로그인',
  signOut: '로그아웃', byokMode: '로컬 API 키', help: '도움말', shortcuts: '단축키',
  darkMode: '다크 모드', lightMode: '라이트 모드', newProject: '새 프로젝트', projectSwitcher: '프로젝트 전환',
} satisfies Partial<Record<keyof typeof en.app, string>>;

export const navigationOverrides = { 'ja-JP': jaNavigation, 'ko-KR': koNavigation };
const ja = { ...en, creationFailure: creationFailure['ja-JP'], missingVideoNodes: '接続済み · 動画ノード不足', videoNodeHelp: videoWarning['ja-JP'], projectList: projectListCopy['ja-JP'], mediaRetry: mediaRetryCopy['ja-JP'], fileSeparator: '、',
  directorFunding: {
    switching: '切り替え中…',
    title: '残高不足',
    hint: '下書きを保持しました。チャージ後に「続ける」を押して送信してください。',
    topUp: 'チャージ',
    key: '自分の API キーを使う',
    local: 'ローカルエージェントを使う',
    resume: '続ける',
  },
  skillCatalog: { overwrite: '上書きして更新', warning: '現在のフォルダをバックアップしてから、すべてのファイルを置き換えます。使用中のローカル変更は失われます。', keep: 'ローカル版を保持', backup: 'バックアップの保存先', local: 'チャットでは編集内容を含むローカル版を使用します。以下はカタログ版です。', community: 'コミュニティ投稿', install: 'インストール', offline: 'OpenTV に同梱されています。オフラインでも確認・インストールできます。', preserved: '新しいバージョンがあります。ローカルの変更は保持されています。', available: '更新があります' }, fileTranscription: transcriptionJa,
  login: { ...en.login, timeout: 'ログインリンクの有効期限が切れました。', renew: 'リンクを再取得', dismiss: '閉じる' },
  videoUpscale: {
    checkOutput: '高画質化した動画を保存しました。サイズまたは長さが想定と異なるため、仕上がりを確認してください。',
    url: '元の動画の HTTPS URL', source: '元の動画 1 本（元の音声を含む）',
    local: 'ローカルの MP4 動画を 1 本選択してください。長さは 30 秒以内、エンコード後のサイズは 5 MB 以下です。動画はこのチャンネルに送信されます。一時アップロードは使用しません。',
    linkHint: '公開されている MP4 の URL のみ使用できます。URL はキャンバスに保存され、ローカルファイルはアップロードされません。',
    confirm: '確認すると、選択したチャンネルとその上流サービスが以下の素材を受信して処理します。料金が発生する場合があります。',
  },
  lipSync: {
    service: 'Lip-Sync サービス',
    storage: '動画1本（元の音声を含む）と吹き替え音声1本が、Sync の組織の素材ライブラリに保存されます。',
    trim: '長さが異なる場合は、短い方に合わせてトリミングします。',
    confirm: '料金がかかる場合があります。Lip-Sync のために両方のファイルを送信しますか？',
    unavailable: '動画と音声の入力に対応する設定済みの Lip-Sync サービスとモデルを選択してください。',
  },
  modelDeclaration: { ...en.modelDeclaration,
    syncHint: 'Sync に直接接続するには https://api.sync.so/v2 と専用の API キーで別のチャンネルを追加し、sync-3 などのモデルを入力してください。',
    protocols: { ...en.modelDeclaration.protocols,
    'runway-video-upscale': '解像度を指定して動画を高画質化', 'openrouter-video-upscale': '倍率を指定して動画を高画質化',
      'sync-lipsync': 'Sync で Lip-Sync' },
  },
  videoReferences: {
    title: '動画と音声のリンク', done: '完了', saved: 'リンクはプロジェクトに保存されます。認証情報を含めないでください。',
    video: '参照動画', audio: '参照音声', add: 'リンクを追加', remove: '削除', earlier: '上へ移動',
    local: referenceLinkCopy.video_ref_local['ja-JP'], formats: 'MP4、WebM、MP3、WAV に対応しています。リンクはローカルファイルの後に並びます。',
    remote: '動画と音声には公開 HTTPS リンクを入力してください。ローカルの動画と音声はアップロードされません。',
    limit: '動画と音声はそれぞれ最大 3 件、種類ごとに合計 15 秒までです。',
    confirm: 'OpenTV がリンクを確認します。このチャンネルとその連携先はプロンプトと素材にアクセスできます。料金が発生する場合があります。',
    summary: (images: number, videos: number, audio: number) => `参照画像 ${images} 枚 · 動画 ${videos} 件 · 音声 ${audio} 件`,
  },
  upscale: { resume: '既存の Runway タスクを照会して結果を取得します。画像は再送信しません。', replace: '元画像を再送信して新しいタスクを開始します。Runway で再度料金が発生する場合があります。', retry: '前回の送信結果は不明です。Runway で確認し、二重課金の可能性を承知の上で再送信します。', reused: 'すべての結果を再利用', limits: 'Runway はエンコード後 5 MiB 以下、各辺 300～8000 px の画像 1 枚に対応します。出力は 2530 万画素以下にしてください。', confirm: '送信前に画像と送信先を確認してください。Runway の料金が発生する場合があります。', image: '元画像 1 枚', output: '出力予定', setup: '設定で Runway の専用 API キーを入力して有効にしてください。' },
  imageMask: {
    first: '先頭画像', confirm: '選択したチャンネルに次の素材を送信して部分編集しますか？',
    upload: 'PNG マスク',
    preview: 'マスクのプレビュー',
    clear: 'マスクを削除',
    missing: '先頭画像を追加してください。',
    changed: '入力が変わりました。マスクを再追加するか削除してください。',
    hint: '先頭画像と同じサイズの透明部分を描き直します。',
    invalid: '透明部分のある 4 MiB 未満、1600 万画素以下の PNG を選択してください。',
    summary: (refs: number, masks: number) => `先頭画像 1 · 参照 ${refs} · マスク ${masks} · プロンプト 1`,
  },
  scultaSetup: scultaSetup['ja-JP'],
  invalidScultaOutput: (format: string) => `生成された ${format} ファイルの形式が無効なため保存されませんでした。モデリングツールのバージョンを確認して再試行してください。`,
  emptyScultaOutput: (format: string) => `生成された ${format} ファイルが空のため保存されませんでした。モデルを確認して再試行してください。`,
  plugins: { ...en.plugins, repair: '修復', staleSession: 'HTTP セッションの認証情報またはアドレスが無効です。「修復」を選んでこのアプリに再接続してください。' },
  scriptShots: scriptShots['ja-JP'],
  desktopControls: { projects: '開いているプロジェクト', model: 'モデル名', script: 'モデリングスクリプト' },
  openskydive: openskydiveJa,
  voiceCompanion: voiceCompanionJa,
  stageActors: jaStageActors,
  seedanceBanner: jaSeedanceBanner,
  review: { captions: '字幕', version: 'バージョン', download: 'ダウンロード' },
  agentStatus: {
    step: '毎回確認', auto: '自動承認', change: '承認方法を変更',
    unread: (count: number) => `未読 ${count} 件`,
  },
  app: { ...en.app,
  mediaPreview: { original: 'オリジナルをプレビュー', insertHint: 'キャンバスにドラッグするか、＋をクリックして追加', add: 'キャンバスに追加', saved: '保存しました', failed: 'ファイルを保存できませんでした。もう一度お試しください。' },
  nativeAudioAlwaysOn: 'このモデルでは常に音声付きの動画が生成されます',
  nativeAudioSilent: 'このモデルでは無音の動画のみ生成されます',
  ...jaNavigation,
} };
const ko = { ...en, creationFailure: creationFailure['ko-KR'], missingVideoNodes: '연결됨 · 동영상 노드 없음', videoNodeHelp: videoWarning['ko-KR'], projectList: projectListCopy['ko-KR'], mediaRetry: mediaRetryCopy['ko-KR'],
  directorFunding: {
    switching: '전환 중…',
    title: '잔액 부족',
    hint: '초안을 보관했습니다. 충전 후 계속을 눌러 전송하세요.',
    topUp: '충전',
    key: '내 API 키 사용',
    local: '로컬 에이전트 사용',
    resume: '계속',
  },
  skillCatalog: { overwrite: '덮어쓰고 업데이트', warning: '현재 폴더를 먼저 백업한 후 모든 파일을 교체합니다. 사용 중인 버전의 로컬 변경 사항은 사라집니다.', keep: '로컬 버전 유지', backup: '백업 저장 위치', local: '채팅에는 수정한 로컬 버전이 사용됩니다. 아래는 카탈로그 버전입니다.', community: '커뮤니티 기여', install: '설치', offline: 'OpenTV에 포함되어 오프라인에서도 확인하고 설치할 수 있습니다.', preserved: '새 버전이 있습니다. 로컬 변경 사항을 유지했습니다.', available: '업데이트 가능' }, fileTranscription: transcriptionKo,
  login: { ...en.login, timeout: '로그인 링크가 만료되었습니다.', renew: '새 링크 받기', dismiss: '닫기' },
  videoUpscale: {
    checkOutput: '업스케일링한 동영상을 저장했습니다. 크기 또는 길이가 예상과 다르므로 결과를 확인하세요.',
    url: '원본 동영상 HTTPS 링크', source: '원본 동영상 1개(원음 포함)',
    local: '길이가 최대 30초이고 인코딩 후 크기가 5 MB 이하인 로컬 MP4 파일 하나를 사용하세요. 파일은 이 채널로 전송됩니다. 임시 업로드는 사용하지 않습니다.',
    linkHint: '공개적으로 접근 가능한 MP4 링크만 사용할 수 있습니다. 링크는 캔버스에 저장되며 로컬 파일은 업로드하지 않습니다.',
    confirm: '확인하면 선택한 채널과 해당 채널의 상위 서비스에서 아래 미디어를 받아 처리합니다. 요금이 부과될 수 있습니다.',
  },
  lipSync: {
    service: 'Lip-Sync 서비스',
    storage: 'Sync가 원음이 포함된 동영상 1개와 더빙 음성 1개를 조직의 에셋 라이브러리에 저장합니다.',
    trim: '길이가 다르면 짧은 쪽에 맞춰 자릅니다.',
    confirm: '요금이 부과될 수 있습니다. Lip-Sync를 위해 두 파일을 전송할까요?',
    unavailable: '동영상 및 음성 입력을 지원하는 설정된 Lip-Sync 서비스와 모델을 선택하세요.',
  },
  modelDeclaration: { ...en.modelDeclaration,
    syncHint: 'Sync에 직접 연결하려면 https://api.sync.so/v2 및 전용 API 키로 별도 채널을 추가하고 sync-3 등의 모델을 입력하세요.',
    protocols: { ...en.modelDeclaration.protocols,
    'runway-video-upscale': '목표 해상도로 동영상 업스케일링', 'openrouter-video-upscale': '배율을 지정해 동영상 업스케일링',
      'sync-lipsync': 'Sync로 Lip-Sync' },
  },
  videoReferences: {
    title: '동영상 및 오디오 링크', done: '완료', saved: '링크는 프로젝트에 저장됩니다. 인증 정보를 포함하지 마세요.',
    video: '참조 동영상', audio: '참조 오디오', add: '링크 추가', remove: '삭제', earlier: '위로 이동',
    local: referenceLinkCopy.video_ref_local['ko-KR'], formats: 'MP4, WebM, MP3, WAV를 지원합니다. 링크는 로컬 파일 뒤에 배치됩니다.',
    remote: '동영상과 오디오에는 공개 HTTPS 링크를 입력하세요. 로컬 동영상과 오디오는 업로드되지 않습니다.',
    limit: '동영상과 오디오는 각각 최대 3개, 종류별로 총 15초까지 가능합니다.',
    confirm: 'OpenTV가 링크를 확인합니다. 이 채널과 상위 서비스 제공자가 프롬프트와 미디어에 접근할 수 있으며 요금이 부과될 수 있습니다.',
    summary: (images: number, videos: number, audio: number) => `참조 이미지 ${images}장 · 동영상 ${videos}개 · 오디오 ${audio}개`,
  },
  upscale: { resume: '기존 Runway 작업을 조회하고 결과를 가져옵니다. 이미지를 다시 보내지 않습니다.', replace: '원본을 다시 보내 새 작업을 시작합니다. Runway에서 다시 요금이 청구될 수 있습니다.', retry: '이전 제출 결과가 불분명합니다. Runway에서 확인했으며 중복 과금 가능성을 이해하고 다시 제출합니다.', reused: '모든 결과 재사용', limits: 'Runway 원본은 인코딩 후 5 MiB 이하, 각 변 300~8000 px인 이미지 한 장이어야 합니다. 출력은 2530만 픽셀 이하여야 합니다.', confirm: '전송 전에 원본과 전송 대상을 확인하세요. Runway에서 요금이 부과될 수 있습니다.', image: '원본 이미지 1장', output: '예상 출력', setup: '설정에서 별도 API 키로 Runway를 활성화하세요.' },
  imageMask: {
    first: '첫 이미지', confirm: '다음 입력을 선택한 채널에 보내 마스크 편집을 진행할까요?',
    upload: 'PNG 마스크',
    preview: '마스크 미리보기',
    clear: '마스크 지우기',
    missing: '첫 이미지를 추가하세요.',
    changed: '입력이 변경되었습니다. 마스크를 다시 추가하거나 지우세요.',
    hint: '첫 이미지와 동일한 크기의 투명 영역을 다시 그립니다.',
    invalid: '투명 영역이 있는 4 MiB 미만, 1600만 화소 이하의 PNG를 선택하세요.',
    summary: (refs: number, masks: number) => `원본 1 · 참조 ${refs} · 마스크 ${masks} · 프롬프트 1`,
  },
  scultaSetup: scultaSetup['ko-KR'],
  invalidScultaOutput: (format: string) => `생성된 ${format} 파일 형식이 잘못되어 저장되지 않았습니다. 모델링 도구 버전을 확인하고 다시 시도하세요.`,
  emptyScultaOutput: (format: string) => `생성된 ${format} 파일이 비어 있어 저장되지 않았습니다. 모델을 확인하고 다시 시도하세요.`,
  plugins: { ...en.plugins, repair: '복구', staleSession: 'HTTP 세션 인증 정보 또는 주소가 유효하지 않습니다. ‘복구’를 선택해 이 앱에 다시 연결하세요.' },
  scriptShots: scriptShots['ko-KR'],
  desktopControls: { projects: '열린 프로젝트', model: '모델 이름', script: '모델링 스크립트' },
  openskydive: openskydiveKo,
  voiceCompanion: voiceCompanionKo,
  stageActors: koStageActors,
  seedanceBanner: koSeedanceBanner,
  review: { captions: '자막', version: '버전', download: '다운로드' },
  agentStatus: {
    step: '단계별 확인', auto: '자동 승인', change: '승인 방식 변경',
    unread: (count: number) => `읽지 않음 ${count}개`,
  },
  app: { ...en.app,
  mediaPreview: { original: '원본 미리보기', insertHint: '캔버스로 드래그하거나 +를 클릭하여 추가', add: '캔버스에 추가', saved: '저장됨', failed: '파일을 저장하지 못했습니다. 다시 시도해 주세요.' },
  nativeAudioAlwaysOn: '이 모델은 항상 오디오가 포함된 동영상을 생성합니다',
  nativeAudioSilent: '이 모델은 무음 동영상만 생성합니다',
  ...koNavigation,
} };
const dictionaries = { 'zh-CN': zh, 'en-US': en, 'ja-JP': ja, 'ko-KR': ko };
export function getTranslations(locale: Locale): TranslationDict {
  return dictionaries[locale] as unknown as TranslationDict;
}
export { zh, en };
