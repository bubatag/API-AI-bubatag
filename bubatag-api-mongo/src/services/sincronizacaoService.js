
const OperacaoSincronizacao = require('../models/OperacaoSincronizacao');

class OperacaoSincronizacaoService {
  // Consulta uma operação pelo usuário e identificador.
  async buscar(usuarioId, operationId) {
    return OperacaoSincronizacao.findOne({
      usuarioId,
      operationId
    });
  }

  // Registra uma nova operação.
  async registrar({ usuarioId, operationId, entidade, acao }) {
    const operacao = new OperacaoSincronizacao({
      usuarioId,
      operationId,
      entidade,
      acao,
      status: 'processando'
    });

    await operacao.save();

    return operacao;
  }

  // Recupera operações que falharam ou ficaram abandonadas.
  // Operações em processamento há menos de 5 minutos
  // não podem ser retomadas por outra requisição.
  async retomar(usuarioId, operationId) {
    const limite = new Date(Date.now() - 5 * 60 * 1000);

    return OperacaoSincronizacao.findOneAndUpdate(
      {
        usuarioId,
        operationId,
        $or: [
          { status: 'falhou' },
          {
            status: 'processando',
            updatedAt: { $lte: limite }
          }
        ]
      },
      {
        $set: {
          status: 'processando',
          erro: null
        }
      },
      {
        new: true,
        runValidators: true
      }
    );
  }

  // Conclui a operação dentro da transação MongoDB.
  async concluir(usuarioId, operationId, resultado, session) {
    const opcoes = {
      new: true,
      runValidators: true
    };

    if (session) {
      opcoes.session = session;
    }

    const operacao = await OperacaoSincronizacao.findOneAndUpdate(
      {
        usuarioId,
        operationId,
        status: 'processando'
      },
      {
        $set: {
          status: 'concluida',
          resultado,
          erro: null
        }
      },
      opcoes
    );

    if (!operacao) {
      throw new Error(
        'Não foi possível concluir a operação de sincronização.'
      );
    }

    return operacao;
  }

  // Marca uma operação como falha sem sobrescrever uma conclusão.
  async marcarFalha(usuarioId, operationId, erro) {
    const mensagem =
      erro?.message || String(erro || 'Erro desconhecido');

    return OperacaoSincronizacao.findOneAndUpdate(
      {
        usuarioId,
        operationId,
        status: 'processando'
      },
      {
        $set: {
          status: 'falhou',
          erro: mensagem
        }
      },
      {
        new: true,
        runValidators: true
      }
    );
  }
}

module.exports = new OperacaoSincronizacaoService();
