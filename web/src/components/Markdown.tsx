import { useMemo, type ReactNode } from 'react';
import { inline, parseMarkdown, type Block, type Inline } from '../lib/markdown';

/** 研报正文。只输出 React 节点，上游给的内容不会被当成网页代码。 */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <Blocks blocks={blocks} />;
}

const rich = (text: string) => inline(text).map(node);

function node(part: Inline, key: number): ReactNode {
  if (typeof part === 'string') return part;
  const body = part.body.map(node);
  if ('href' in part) {
    return (
      <a key={key} href={part.href} target="_blank" rel="noreferrer noopener">
        {body}
      </a>
    );
  }
  const { tag: Tag } = part;
  return <Tag key={key}>{body}</Tag>;
}

function Blocks({ blocks }: { blocks: Block[] }) {
  return blocks.map((block, i) => {
    switch (block.type) {
      case 'heading': {
        const Tag = `h${Math.min(4, block.level + 1)}` as 'h2' | 'h3' | 'h4';
        return <Tag key={i}>{rich(block.text)}</Tag>;
      }
      case 'list': {
        const List = block.items[0]!.number === undefined ? 'ul' : 'ol';
        return (
          <List key={i}>
            {block.items.map((item, j) => (
              // 编号照原文写的来，中间隔着别的内容也接得上
              <li key={j} value={item.number}>
                {rich(item.text)}
                <Blocks blocks={item.blocks} />
              </li>
            ))}
          </List>
        );
      }
      case 'quote':
        return (
          <blockquote key={i}>
            <Blocks blocks={block.blocks} />
          </blockquote>
        );
      case 'table':
        return (
          <div key={i} className="article-table">
            <table>
              {block.head && (
                <thead>
                  <tr>
                    {block.head.map((cell, j) => (
                      <th key={j}>{rich(cell)}</th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody>
                {block.rows.map((row, j) => (
                  <tr key={j}>
                    {row.map((cell, k) => (
                      <td key={k}>{rich(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return <p key={i}>{rich(block.text)}</p>;
    }
  });
}
