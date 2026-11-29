# 多路推理临时区的异步活跃性与复用编译

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

范围为字节半开区间，align 为起始位置的倍数。cancel_notice 表示停发请求。read_done 才确认消费者已读完。持久输出需要显式 release。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
