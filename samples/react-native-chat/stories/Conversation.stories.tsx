import type { Meta, StoryObj } from '@storybook/react-native';
import { Page } from '../../conversation/src/Pages';

// The pages of samples/conversation, on a device.
const meta: Meta<typeof Page> = { title: 'Distri Native/Conversation', component: Page, parameters: { layout: 'fullscreen' } };
export default meta;
type Story = StoryObj<typeof Page>;

export const Channel: Story = { args: { name: 'channel' } };
export const WithOneAgent: Story = { args: { name: 'direct' } };
export const Transcript: Story = { args: { name: 'transcript' } };
export const States: Story = { args: { name: 'states' } };
export const MarkdownDocument: Story = { args: { name: 'markdown' }, name: 'Markdown document' };
export const Light: Story = { args: { name: 'channel', dark: false } };
