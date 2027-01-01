import { createChat } from '@shadcn/helpers/ai-sdk';

export const aiSdkDemoChat = createChat()
  .user('What changed in this release?')
  .assistant('The release adds keyboard shortcuts and faster search.')
  .user('Can you show me the shortcuts?')
  .assistant('Press ⌘K to search and ⌘Enter to submit.');
